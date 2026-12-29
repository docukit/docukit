import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $setSelection,
  type ElementNode,
} from "lexical";
import { randomOf } from "../../docnode/benchmarks/kevin/seeded.js";
import {
  $alignSelectionFormat,
  $locateIn,
  PEERS,
  type DocumentView,
  type PeerName,
} from "./editing.js";
import { peerOf } from "./cases.js";
import type { Subject } from "./subject.js";

/**
 * Our seeded random histories (not on Gerard's page): 3 peers, 5 rounds. In
 * a round every peer goes offline and runs 1 to 3 seeded commands (type a
 * unique word, delete, bold, Enter, Backspace, move a paragraph, undo), then
 * all sync in a seeded order. The same commands for every subject.
 *
 * A command keeps its places as fractions (0 to 1) and finds them in the
 * peer's own document when it runs, so the history is the same even when a
 * subject left another document.
 */
export type RandomCommand =
  | { kind: "type"; token: string; p: number; at: number }
  | { kind: "delete"; p: number; at: number; len: number }
  | { kind: "bold"; p: number; at: number; len: number }
  | { kind: "enter"; p: number; at: number }
  | { kind: "backspace"; p: number }
  | { kind: "move"; p: number; to: number }
  | { kind: "undo" };

type Round = { peer: PeerName; command: RandomCommand }[];

const ROUNDS = 5;
/** The 40 histories of the milestone page. */
export const CI_SEEDS = 40;
export const WORDS =
  "river stone market window pencil garden silver quiet ladder orange bridge candle winter meadow harbor forest copper signal shadow lantern".split(
    " ",
  );

/** Seeded random numbers (mulberry32), with a whole number below `limit` and a shuffle. */
export function makeRandom(seed: number) {
  const next = randomOf(seed);
  const int = (limit: number) => Math.floor(next() * limit);
  return {
    next,
    int,
    shuffle: <T>(items: T[]): T[] => {
      const copy = [...items];
      for (let index = copy.length - 1; index > 0; index--) {
        const other = Math.floor(next() * (index + 1));
        [copy[index], copy[other]] = [copy[other]!, copy[index]!];
      }
      return copy;
    },
  };
}

function generateHistory(seed: number) {
  const random = makeRandom(seed * 7919 + 13);
  const sentence = () =>
    Array.from(
      { length: 4 + random.int(6) },
      () => WORDS[random.int(WORDS.length)]!,
    ).join(" ");
  const paragraphs = Array.from({ length: 5 }, sentence);
  const rounds: Round[] = [];
  let words = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const commands: Round = [];
    for (const peer of PEERS) {
      const count = 1 + random.int(3);
      for (let index = 0; index < count; index++) {
        const roll = random.next();
        const p = random.next();
        const at = random.next();
        const len = random.next();
        const command: RandomCommand =
          roll < 0.35
            ? { kind: "type", token: `T${peer}${words++}_`, p, at }
            : roll < 0.5
              ? { kind: "delete", p, at, len }
              : roll < 0.6
                ? { kind: "bold", p, at, len }
                : roll < 0.72
                  ? { kind: "enter", p, at }
                  : roll < 0.8
                    ? { kind: "backspace", p }
                    : roll < 0.9
                      ? { kind: "move", p, to: at }
                      : { kind: "undo" };
        commands.push({ peer, command });
      }
    }
    rounds.push(commands);
  }
  return { seed, paragraphs, rounds };
}

export function $initParagraphs(paragraphs: string[]) {
  const root = $getRoot();
  for (const text of paragraphs)
    root.append($createParagraphNode().append($createTextNode(text)));
}

/** A typed word: `T`, its peer, a number and `_`, so it is unique. */
const TOKEN = /T[abc]\d+_/g;

/** The offsets inside a typed word (between its first and last letter). */
function insideTokens(text: string, from: number) {
  const inside = new Set<number>();
  for (const { index, 0: token } of text.matchAll(TOKEN))
    for (let at = index + from; at < index + token.length; at++) inside.add(at);
  return inside;
}

/** Offsets where the caret can go without landing inside a typed word. */
function allowedOffsets(text: string) {
  const inside = insideTokens(text, 1);
  return Array.from({ length: text.length + 1 }, (_, at) => at).filter(
    (at) => !inside.has(at),
  );
}

/** The letters that are not part of a typed word. */
function fillerLetters(text: string) {
  const inside = insideTokens(text, 0);
  return Array.from({ length: text.length }, (_, at) => at).filter(
    (at) => !inside.has(at),
  );
}

function $select(block: ElementNode, start: number, end: number) {
  const from = $locateIn(block, start);
  const to = $locateIn(block, end);
  if (!from || !to) return undefined;
  const selection = $createRangeSelection();
  selection.anchor.set(from[0].getKey(), from[1], "text");
  selection.focus.set(to[0].getKey(), to[1], "text");
  $setSelection(selection);
  return selection;
}

/** Selects the caret at a place of `block` outside typed words. */
function $caret(block: ElementNode, at: number) {
  const text = block.getTextContent();
  if (text.length === 0) return block.selectStart();
  const allowed = allowedOffsets(text);
  const offset = allowed[Math.floor(at * allowed.length)]!;
  return $select(block, offset, offset);
}

/** Runs one command inside an editor update. */
export function $execCommand(
  command: Exclude<RandomCommand, { kind: "undo" }>,
) {
  const blocks = $getRoot().getChildren().filter($isElementNode);
  const block = blocks[Math.floor(command.p * blocks.length)];
  if (!block) return { applied: false };
  const text = block.getTextContent();
  switch (command.kind) {
    case "type": {
      const selection = $caret(block, command.at);
      if (!selection) return { applied: false };
      selection.insertText(command.token);
      return { applied: true, token: command.token };
    }
    case "delete": {
      const filler = fillerLetters(text);
      if (filler.length === 0) return { applied: false };
      const start = filler[Math.floor(command.at * filler.length)]!;
      const length = Math.max(1, Math.round(command.len * 6));
      let end = start;
      while (end - start < length && filler.includes(end)) end++;
      const selection = $select(block, start, end);
      if (!selection) return { applied: false };
      selection.removeText();
      return { applied: true };
    }
    case "bold": {
      if (text.length === 0) return { applied: false };
      const start = Math.floor(command.at * text.length);
      const end = Math.min(
        text.length,
        start + 1 + Math.floor(command.len * (text.length - start)),
      );
      const selection = $select(block, start, end);
      if (!selection) return { applied: false };
      $alignSelectionFormat(selection).formatText("bold");
      return { applied: true };
    }
    case "enter": {
      const selection = $caret(block, command.at);
      if (!selection) return { applied: false };
      selection.insertParagraph();
      return { applied: true };
    }
    case "backspace":
      if (blocks.indexOf(block) === 0) return { applied: false };
      block.selectStart().deleteCharacter(true);
      return { applied: true };
    case "move": {
      const target = blocks[Math.floor(command.to * blocks.length)]!;
      // Moving a block right after the one it already follows changes
      // nothing, so it is not an undo step.
      if (target.is(block) || target.getNextSibling()?.is(block))
        return { applied: false };
      target.insertAfter(block);
      return { applied: true };
    }
  }
}

export const textOf = (view: DocumentView) =>
  view.blocks.map((block) => block.text).join("\n");
export const timesIn = (text: string, word: string) =>
  text.split(word).length - 1;

/**
 * Every applied command is one undo step, and an undo reverts the peer's
 * last step: if it typed a word, that word must be gone. The intention is
 * kept when every other typed word is in the document exactly once and
 * every undone word is gone. What is wrong, if anything.
 */
function problemsOf(typed: Set<string>, undone: Set<string>, text: string) {
  const lost: string[] = [];
  const duplicated: string[] = [];
  const stillThere: string[] = [];
  for (const word of typed) {
    const times = timesIn(text, word);
    if (undone.has(word)) {
      if (times > 0) stillThere.push(word);
    } else if (times === 0) lost.push(word);
    else if (times > 1) duplicated.push(word);
  }
  return [
    lost.length ? `lost ${lost.join(" ")}` : "",
    duplicated.length ? `duplicated ${duplicated.join(" ")}` : "",
    stillThere.length ? `undone but still there ${stillThere.join(" ")}` : "",
  ].filter(Boolean);
}

/**
 * Plays the history of `seed`: whether every peer ends with the same
 * document, and the intention: "ok", or what is wrong in one line (errors
 * first).
 */
export async function playHistory(subject: Subject, seed: number) {
  const history = generateHistory(seed);
  const typed = new Set<string>();
  const undone = new Set<string>();
  /** Each peer's applied commands, for its undo: the word it typed, if any. */
  const steps: Record<PeerName, (string | undefined)[]> = {
    a: [],
    b: [],
    c: [],
  };
  const errors: string[] = [];
  const session = await subject.createSession(
    () => $initParagraphs(history.paragraphs),
    PEERS,
  );
  try {
    const random = makeRandom(seed * 31);
    for (const round of history.rounds) {
      session.offline();
      for (const { peer: name, command } of round) {
        const peer = peerOf(session, name);
        try {
          if (command.kind === "undo") {
            const word = steps[name].pop();
            peer.undo();
            if (word !== undefined) undone.add(word);
          } else {
            let result: { applied: boolean; token?: string } = {
              applied: false,
            };
            peer.edit(() => {
              result = $execCommand(command);
            });
            if (result.applied) steps[name].push(result.token);
            if (result.token !== undefined) typed.add(result.token);
          }
        } catch (error) {
          errors.push(`${name} ${command.kind}: ${String(error)}`);
        }
        await session.settle();
      }
      await session.sync(random.shuffle(PEERS));
    }
    const views = PEERS.map((name) => peerOf(session, name).view());
    const first = views[0]!;
    const problems = [
      ...[...errors, ...session.errors()].map((error) => `error ${error}`),
      ...problemsOf(typed, undone, textOf(first)),
    ];
    return {
      converged: views.every((view) => view.describe === first.describe),
      documents: views.map(textOf),
      intention: problems.length ? problems.join("; ") : "ok",
    };
  } finally {
    session.dispose();
  }
}
