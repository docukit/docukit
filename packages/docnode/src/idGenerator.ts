import { ownId } from "./utils.js";

// RFC 4648 §5 alphabet: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
// But Lexicographically sorted.
export const base64Alphabet =
  "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
const ALPH_LEN = 64;
const FIRST_CHAR = base64Alphabet[0]!;
/** The most digits the clock of a `session.clock` id has. */
const CLOCK_DIGITS = 8;
/** The largest clock of a `session.clock` id (see `clockAt`). */
export const MAX_CLOCK = ALPH_LEN ** CLOCK_DIGITS - 1;
/**
 * The most characters the session of a `session.clock` id has; the sessions
 * `NodeIds` makes have 9. A batch or a stored document writes the
 * session of a run once, and reading it writes the session into each id of
 * the run: the bound keeps a few bytes from making a lot of text. An id with
 * a longer session is written whole, as one of a custom generator.
 */
export const MAX_SESSION_LENGTH = 64;
/** The random characters of a session: 54 bits. */
const SESSION_LENGTH = 9;

// O(1) char -> index map
const IDX = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPH_LEN; i++) IDX[base64Alphabet.charCodeAt(i)] = i;

export function numberToBase64(num: number): string {
  if (num === 0) return FIRST_CHAR;
  let result = "";
  while (num > 0) {
    result = base64Alphabet[num % 64] + result;
    num = Math.floor(num / 64);
  }
  return result;
}

/** Crockford's base 32 in lowercase: the characters of a ULID. */
const ULID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/**
 * A new lowercase ULID, the default id of a document: its time in
 * milliseconds in 10 characters, then 16 random ones (80 bits), as the
 * `ulid` package makes them.
 */
export function ulid() {
  let time = Date.now();
  let id = "";
  for (let i = 0; i < 10; i++) {
    id = ULID_ALPHABET[time % 32]! + id;
    time = Math.floor(time / 32);
  }
  for (const byte of crypto.getRandomValues(new Uint8Array(16)))
    id += ULID_ALPHABET[byte & 31]!;
  return id;
}

function randomStringBase64(len: number): string {
  const out = new Array(len);
  const CHARS_PER_U32 = 5;
  const u32Count = Math.ceil(len / CHARS_PER_U32);
  const buf32 = new Uint32Array(u32Count);
  crypto.getRandomValues(buf32);
  let o = 0; // output index
  for (let i = 0; i < u32Count; i++) {
    const v = buf32[i]!;
    for (let k = 0; k < CHARS_PER_U32 && o < len; k++) {
      out[o++] = base64Alphabet[(v >>> (k * 6)) & 63]!;
    }
  }
  return out.join("");
}

function incrementStringInBase64(str: string): string {
  const n = str.length;
  for (let i = n - 1; i >= 0; i--) {
    const idx = IDX[str.charCodeAt(i)]!;
    /* v8 ignore if -- @preserve */
    if (idx < 0) throw new Error("Invalid base64 digit");
    if (idx !== ALPH_LEN - 1) {
      const tailLen = n - i - 1;
      // bump current digit, reset the tail to the first alphabet char
      return (
        str.slice(0, i) +
        base64Alphabet[idx + 1] +
        (tailLen ? FIRST_CHAR.repeat(tailLen) : "")
      );
    }
    // carry continues
  }
  // all digits were max, prepend next and reset the rest
  return base64Alphabet[1] + FIRST_CHAR.repeat(n);
}

/**
 * The clock of an id `session.clock` whose dot is at `dot`, if the session
 * has at most `MAX_SESSION_LENGTH` characters and `numberToBase64` writes the
 * clock back the same (up to 8 digits); else -1. Every place that splits a
 * node id uses it, so all agree on which ids are `session.clock`.
 */
export function clockAt(id: string, dot: number) {
  const length = id.length - dot - 1;
  if (dot < 1 || dot > MAX_SESSION_LENGTH) return -1;
  if (length < 1 || length > CLOCK_DIGITS) return -1;
  if (length > 1 && id.charCodeAt(dot + 1) === 45) return -1; // "-" = 0
  let clock = 0;
  for (let i = dot + 1; i < id.length; i++) {
    const digit = IDX[id.charCodeAt(i)] ?? -1;
    if (digit < 0) return -1;
    clock = clock * ALPH_LEN + digit;
  }
  return clock;
}

/** The number a `numberToBase64` string stands for, from `from` to its end. */
function base64ToNumber(text: string, from: number) {
  let num = 0;
  for (let i = from; i < text.length; i++)
    num = num * ALPH_LEN + IDX[text.charCodeAt(i)]!;
  return num;
}

/**
 * The node ids of a document's session: `session.clock`, the session being
 * 9 random characters (54 bits, as many as Yjs 14's client id) and the
 * clock growing from 0, so that ids grow monotonically and seldom collide.
 * There is no time in the session: in every update a random character
 * protects more than a character of milliseconds.
 *
 * Two replicas can still get the same session. Like Yjs with its client id
 * (`cleanupTransactions`), a replica that receives an id of its session that
 * it did not make yet takes a new session (`collides`, `renew`): what it
 * writes next can no longer collide. What collided before stays as it was.
 * So does one that loads a document with nodes of its session (`avoid`).
 *
 * It also keeps the table of the sessions its nodes are of, like the client
 * ids of Yjs's struct store: a node keeps the index of its session and its
 * clock as numbers, so a stored document writes runs of ids without parsing
 * them (see `Doc.toJSON`).
 */
export class NodeIds {
  private _session = "";
  protected _clock = FIRST_CHAR;
  /** How many ids this session made: `_clock` as a number. */
  protected _made = 0;
  /** The sessions of the document's nodes, by index. */
  private _sessions: string[] = [];
  /**
   * The index of each session, made when a lookup needs it. A load drops it
   * (`forgetIndexes`): a document many clients wrote has a session per
   * client, and the map would keep an entry for each though the document may
   * never look one up again.
   */
  private _indexes: Map<string, number> | undefined;
  /** The index of `_session` in `_sessions`. */
  private _index = 0;
  /** The clock of the id `split` read last. */
  private _splitClock = 0;

  constructor() {
    this.renew();
  }

  /** The next id. */
  readonly generate = () => {
    const id = `${this._session}.${this._clock}`;
    this._clock = incrementStringInBase64(this._clock);
    this._made++;
    return id;
  };

  /**
   * The clock of the first of `count` ids of the session taken at once, as
   * the letters of a text take them (see `modes/ordered/text.ts`): nodes and letters share
   * the clock, like the structs of a Yjs client.
   */
  take(count: number) {
    const clock = this._made;
    this._made += count;
    this._clock = numberToBase64(this._made);
    return clock;
  }

  /** Starts a new session: later ids are of it. */
  renew() {
    this._session = randomStringBase64(SESSION_LENGTH);
    this._clock = FIRST_CHAR;
    this._made = 0;
    this._index = this.register(this._session);
  }

  /**
   * Takes a new session if it is one of `sessions`, those of a document being
   * loaded: the next ids would be the ones its nodes have.
   */
  avoid(sessions: readonly string[]) {
    if (sessions.includes(this._session)) this.renew();
  }

  /** The index of `session` in the table, which gets it if it is new. */
  register(session: string) {
    const sessions = this._sessions;
    if (sessions[0] === session) return 0;
    // A literal of one: a first push would reserve 17 slots.
    if (sessions.length === 0) return ((this._sessions = [session]), 0);
    let indexes = this._indexes;
    if (!indexes) {
      indexes = this._indexes = new Map();
      for (let i = 0; i < sessions.length; i++) indexes.set(sessions[i]!, i);
    }
    let index = indexes.get(session);
    if (index === undefined) {
      index = sessions.push(session) - 1;
      indexes.set(session, index);
    }
    return index;
  }

  /** Drops the map of indexes: `register` makes it again when it needs it. */
  forgetIndexes() {
    this._indexes = undefined;
  }

  /** A session of the table. */
  session(index: number) {
    return this._sessions[index]!;
  }

  /**
   * The index of the session of an id of the form `session.clock`, which
   * the table gets if it is new, and its clock in `splitClock`. An id that
   * would not be written back the same from them (one of a custom
   * generator) gives -1.
   */
  split(id: string) {
    const dot = id.lastIndexOf(".");
    const clock = clockAt(id, dot);
    if (clock < 0) {
      ownId(id);
      return -1;
    }
    this._splitClock = clock;
    return this.register(id.slice(0, dot));
  }

  /** The clock of the id `split` read last. */
  get splitClock() {
    return this._splitClock;
  }

  /**
   * Whether `id` is of this session, with a clock it has not reached: only
   * another replica with the same session makes it. Ids it made itself (an
   * undo, a change sent back) are behind.
   */
  collides(id: string) {
    const length = this._session.length;
    return (
      id.charCodeAt(length) === 46 &&
      id.startsWith(this._session) &&
      base64ToNumber(id, length + 1) >= this._made
    );
  }
}
