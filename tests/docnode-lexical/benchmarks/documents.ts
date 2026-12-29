import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { SerializedPartialNode } from "lexical";
import * as v from "valibot";

/**
 * The seeded documents and edits of the sizes, the same for every subject.
 * They come from the research harness (`fair-comparison/documents.ts`).
 */
export function makeRandom(seed: number) {
  let state = seed;
  const next = () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (limit: number) => Math.floor(next() * limit) };
}
type Random = ReturnType<typeof makeRandom>;

const WORDS =
  "the a one this that every small large early later quiet bright warm cold new old clear strong short long report team product customer budget meeting quarter market growth revenue release update review design plan change feature decision result number goal issue question answer summary document paragraph sentence editor comment draft version history record system service server client browser network people company project schedule deadline morning evening today tomorrow because although while before after during however therefore also often usually sometimes never always really very quite".split(
    " ",
  );

function sentence(random: Random) {
  const words = Array.from(
    { length: 8 + random.int(12) },
    () => WORDS[random.int(WORDS.length)]!,
  );
  words[0] = words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1);
  return `${words.join(" ")}.`;
}

const paragraph = (random: Random) =>
  Array.from({ length: 1 + random.int(4) }, () => sentence(random)).join(" ");

/** Realistic text of an exact length. */
export function textOfLength(length: number, seed: number) {
  const random = makeRandom(seed);
  let text = "";
  while (text.length < length) text += `${sentence(random)} `;
  return text.slice(0, length);
}

export function makeDocument(paragraphs: number, seed: number) {
  const random = makeRandom(seed);
  return Array.from({ length: paragraphs }, () => paragraph(random));
}

/** `p` and `at` are fractions of the paragraphs and of the paragraph's length. */
export type SessionEdit =
  | { kind: "type"; p: number; at: number; letter: string }
  | { kind: "delete"; p: number; at: number }
  | { kind: "bold"; p: number; at: number; len: number }
  | { kind: "enter"; p: number; at: number }
  | { kind: "backspace"; p: number };

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

/** The seeded session: 60 % type, 25 % delete, 10 % bold, 3 % Enter, 2 % Backspace. */
export function makeSession(edits: number, seed: number) {
  const random = makeRandom(seed);
  return Array.from({ length: edits }, (): SessionEdit => {
    const p = random.next();
    const at = random.next();
    const roll = random.next();
    if (roll < 0.6)
      return { kind: "type", p, at, letter: LETTERS[random.int(26)]! };
    if (roll < 0.85) return { kind: "delete", p, at };
    if (roll < 0.95) return { kind: "bold", p, at, len: random.next() };
    if (roll < 0.98) return { kind: "enter", p, at };
    return { kind: "backspace", p };
  });
}

const SerializedNode: v.GenericSchema<SerializedPartialNode> = v.looseObject({
  type: v.string(),
  children: v.exactOptional(v.array(v.lazy(() => SerializedNode))),
});

/** The March document (see README): a gzipped Lexical editor state. */
export const readMarch = (file: string | URL) =>
  v.parse(
    v.object({ root: v.object({ children: v.array(SerializedNode) }) }),
    JSON.parse(gunzipSync(readFileSync(file)).toString()),
  );
