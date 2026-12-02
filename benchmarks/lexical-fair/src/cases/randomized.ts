// The shared random check: the same command history, from the same seeds, for every subject. Convergence and intention
// are reported separately. Ported from the research harness (fair-comparison/randomized.ts), unchanged in behavior.
//
// Commands use fractions (0..1) and are resolved against each peer's local state when they run, so the history is the
// same even when a subject left a different state.
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isTextNode,
  $setSelection,
  type ElementNode,
  type TextNode,
} from "lexical";

import { $alignSelectionFormat, type PeerName } from "./editing.ts";

export type RandomCommand =
  | { kind: "type"; token: string; p: number; at: number }
  | { kind: "delete"; p: number; at: number; len: number }
  | { kind: "bold"; p: number; at: number; len: number }
  | { kind: "enter"; p: number; at: number }
  | { kind: "backspace"; p: number }
  | { kind: "move"; p: number; to: number }
  | { kind: "undo" };

export type Round = { peer: PeerName; command: RandomCommand }[];
export type History = { seed: number; paragraphs: string[]; rounds: Round[] };

export const RANDOM_PEERS: PeerName[] = ["a", "b", "c"];

const ROUNDS = 5;
const WORDS =
  "river stone market window pencil garden silver quiet ladder orange bridge candle winter meadow harbor forest copper signal shadow lantern".split(
    " ",
  );

export function makeRandom(seed: number) {
  let state = seed;
  const next = (): number => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (limit: number): number => Math.floor(next() * limit),
    shuffle: <T>(items: T[]): T[] => {
      const copy = [...items];
      for (let index = copy.length - 1; index > 0; index--) {
        const other = Math.floor(next() * (index + 1));
        const held = copy[index];
        const swap = copy[other];
        if (held === undefined || swap === undefined) continue;
        copy[index] = swap;
        copy[other] = held;
      }
      return copy;
    },
  };
}

const sentence = (random: ReturnType<typeof makeRandom>): string => {
  const count = 4 + random.int(6);
  return Array.from(
    { length: count },
    () => WORDS[random.int(WORDS.length)] ?? "stone",
  ).join(" ");
};

export function generateHistory(seed: number): History {
  const random = makeRandom(seed * 7919 + 13);
  const paragraphs = Array.from({ length: 5 }, () => sentence(random));
  const rounds: Round[] = [];
  let tokenCounter = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const commands: Round = [];
    for (const peer of RANDOM_PEERS) {
      const count = 1 + random.int(3);
      for (let index = 0; index < count; index++) {
        const roll = random.next();
        const p = random.next();
        const at = random.next();
        const len = random.next();
        if (roll < 0.35) {
          commands.push({
            peer,
            command: {
              kind: "type",
              token: `T${peer}${tokenCounter++}_`,
              p,
              at,
            },
          });
        } else if (roll < 0.5) {
          commands.push({ peer, command: { kind: "delete", p, at, len } });
        } else if (roll < 0.6) {
          commands.push({ peer, command: { kind: "bold", p, at, len } });
        } else if (roll < 0.72) {
          commands.push({ peer, command: { kind: "enter", p, at } });
        } else if (roll < 0.8) {
          commands.push({ peer, command: { kind: "backspace", p } });
        } else if (roll < 0.9) {
          commands.push({ peer, command: { kind: "move", p, to: at } });
        } else {
          commands.push({ peer, command: { kind: "undo" } });
        }
      }
    }
    rounds.push(commands);
  }
  return { seed, paragraphs, rounds };
}

export function $initHistory(paragraphs: string[]): void {
  const root = $getRoot();
  for (const text of paragraphs) {
    root.append($createParagraphNode().append($createTextNode(text)));
  }
}

const TOKEN = /T[abc]\d+_/g;

/** Offsets where the caret can go without landing inside a token. */
function allowedOffsets(text: string): number[] {
  const forbidden = new Set<number>();
  for (const match of text.matchAll(TOKEN)) {
    const start = match.index;
    for (let at = start + 1; at < start + match[0].length; at++) {
      forbidden.add(at);
    }
  }
  const allowed: number[] = [];
  for (let at = 0; at <= text.length; at++) {
    if (!forbidden.has(at)) allowed.push(at);
  }
  return allowed;
}

function fillerChars(text: string): number[] {
  const inToken = new Set<number>();
  for (const match of text.matchAll(TOKEN)) {
    const start = match.index;
    for (let at = start; at < start + match[0].length; at++) inToken.add(at);
  }
  const filler: number[] = [];
  for (let at = 0; at < text.length; at++) {
    if (!inToken.has(at)) filler.push(at);
  }
  return filler;
}

function $locate(
  block: ElementNode,
  offset: number,
): [TextNode, number] | null {
  const texts = block.getAllTextNodes();
  let accumulated = 0;
  for (const [index, text] of texts.entries()) {
    const size = text.getTextContentSize();
    if (
      offset < accumulated + size ||
      (offset === accumulated + size && index === texts.length - 1)
    ) {
      return [text, offset - accumulated];
    }
    accumulated += size;
  }
  return null;
}

function $select(block: ElementNode, start: number, end: number) {
  const startPoint = $locate(block, start);
  const endPoint = $locate(block, end);
  if (startPoint === null || endPoint === null) return null;
  const selection = $createRangeSelection();
  selection.anchor.set(startPoint[0].getKey(), startPoint[1], "text");
  selection.focus.set(endPoint[0].getKey(), endPoint[1], "text");
  $setSelection(selection);
  return selection;
}

function $blocks(): ElementNode[] {
  return $getRoot().getChildren().filter($isElementNode);
}

/** Runs one command inside an editor.update. */
export function $execCommand(
  command: Exclude<RandomCommand, { kind: "undo" }>,
): { applied: boolean; token?: string } {
  const blocks = $blocks();
  if (blocks.length === 0) return { applied: false };
  const block = blocks[Math.floor(command.p * blocks.length)];
  if (block === undefined) return { applied: false };
  const text = block.getTextContent();

  if (command.kind === "type") {
    const allowed = allowedOffsets(text);
    const offset = allowed[Math.floor(command.at * allowed.length)] ?? 0;
    const selection =
      text.length === 0 ? block.selectStart() : $select(block, offset, offset);
    if (selection === null) return { applied: false };
    selection.insertText(command.token);
    return { applied: true, token: command.token };
  }
  if (command.kind === "delete") {
    const filler = fillerChars(text);
    if (filler.length === 0) return { applied: false };
    const start = filler[Math.floor(command.at * filler.length)] ?? 0;
    const maxLength = Math.max(1, Math.round(command.len * 6));
    let end = start;
    while (end - start < maxLength && filler.includes(end)) end++;
    if (end === start) return { applied: false };
    const selection = $select(block, start, end);
    if (selection === null) return { applied: false };
    selection.removeText();
    return { applied: true };
  }
  if (command.kind === "bold") {
    if (text.length === 0) return { applied: false };
    const start = Math.floor(command.at * text.length);
    const end = Math.min(
      text.length,
      start + 1 + Math.floor(command.len * (text.length - start)),
    );
    const selection = $select(block, start, end);
    if (selection === null) return { applied: false };
    $alignSelectionFormat(selection).formatText("bold");
    return { applied: true };
  }
  if (command.kind === "enter") {
    const allowed = allowedOffsets(text);
    const offset = allowed[Math.floor(command.at * allowed.length)] ?? 0;
    const selection =
      text.length === 0 ? block.selectStart() : $select(block, offset, offset);
    if (selection === null) return { applied: false };
    selection.insertParagraph();
    return { applied: true };
  }
  if (command.kind === "backspace") {
    if (blocks.indexOf(block) === 0) return { applied: false };
    block.selectStart().deleteCharacter(true);
    return { applied: true };
  }
  // move
  const target = blocks[Math.floor(command.to * blocks.length)];
  if (target === undefined || target.is(block)) return { applied: false };
  // If the block is already right after the target, the move changes nothing: it does not count as an undo step
  // (added in the research's public-benchmarks copy; it was the artifact of seed 10).
  const next = target.getNextSibling();
  if (next !== null && next.is(block)) return { applied: false };
  target.insertAfter(block);
  return { applied: true };
}

export type IntentReport = {
  /** Tokens that should be there and are not (or were split). */
  lost: string[];
  /** Tokens that appear more than once. */
  duplicated: string[];
  /** Tokens their author undid that are still in the document. */
  undoneStillPresent: string[];
  expected: number;
};

/**
 * Every applied command is one undo step. An undo reverts that peer's last step: if it was a token, that token must no
 * longer be in the document.
 */
export function scoreIntent(
  typed: Set<string>,
  undone: Set<string>,
  finalText: string,
): IntentReport {
  const report: IntentReport = {
    lost: [],
    duplicated: [],
    undoneStillPresent: [],
    expected: 0,
  };
  const count = (token: string): number => finalText.split(token).length - 1;
  for (const token of typed) {
    if (undone.has(token)) {
      if (count(token) > 0) report.undoneStillPresent.push(token);
      continue;
    }
    report.expected++;
    const occurrences = count(token);
    if (occurrences === 0) report.lost.push(token);
    if (occurrences > 1) report.duplicated.push(token);
  }
  return report;
}
