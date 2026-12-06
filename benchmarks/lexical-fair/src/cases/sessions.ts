// The "Randomized sessions" of Gerard Rovira's comparison page (docnode-lexical-vs-lexical-y.html), run again here: two
// people make 6 edits each while offline, then both sync, once. A word counts as kept when it is in the final document
// exactly once. As on the page: documents of 1 to 50 paragraphs, two mixes of edits (typing only; typing, Enter and
// bold), 150 sessions for each, both server orders.
//
// The page does not say its seeds, how often an edit is Enter or bold, or where they go. Here: 60 % type a unique word,
// 20 % Enter and 20 % bold a word, each in a random place (never inside a word typed in the session). The edits come
// from a seed, so every run and every subject gets the same ones.
import { $getRoot, $isElementNode } from "lexical";

import { $alignSelectionFormat, $selectIn } from "./editing.ts";
import { $execCommand, makeRandom, type RandomCommand } from "./randomized.ts";

export const MIXES = ["typing", "typing, Enter and bold"] as const;
export const PARAGRAPHS = [1, 2, 5, 10, 25, 50];
/** Each seed is two sessions: one for each server order. */
export const SEEDS = 75;
const EDITS = 6;

type SessionPeer = "a" | "b";
type SessionEdit = RandomCommand & { kind: "type" | "enter" | "bold" };
export type GerardSession = {
  paragraphs: string[];
  edits: Record<SessionPeer, SessionEdit[]>;
};

const WORDS =
  "river stone market window pencil garden silver quiet ladder orange bridge candle winter meadow harbor forest copper signal shadow lantern".split(
    " ",
  );

export function generateSession(
  mix: (typeof MIXES)[number],
  paragraphs: number,
  seed: number,
): GerardSession {
  const random = makeRandom(
    seed * 7919 + paragraphs * 31 + MIXES.indexOf(mix) * 7,
  );
  const sentence = () =>
    Array.from(
      { length: 5 + random.int(6) },
      () => WORDS[random.int(WORDS.length)] ?? "stone",
    ).join(" ");
  let words = 0;
  const edit = (peer: SessionPeer): SessionEdit => {
    const roll = mix === "typing" ? 0 : random.next();
    const p = random.next();
    const at = random.next();
    if (roll < 0.6)
      return { kind: "type", token: `T${peer}${words++}_`, p, at };
    return roll < 0.8
      ? { kind: "enter", p, at }
      : { kind: "bold", p, at, len: 0 };
  };
  const edits = (peer: SessionPeer) =>
    Array.from({ length: EDITS }, () => edit(peer));
  return {
    paragraphs: Array.from({ length: paragraphs }, sentence),
    edits: { a: edits("a"), b: edits("b") },
  };
}

/** Makes the edit in the current editor. Returns the word it typed, if any. */
export function $execEdit(edit: SessionEdit): string | undefined {
  if (edit.kind !== "bold") return $execCommand(edit).token;
  const blocks = $getRoot().getChildren().filter($isElementNode);
  const index = Math.floor(edit.p * blocks.length);
  const text = blocks[index]?.getTextContent() ?? "";
  if (text.trim() === "") return undefined;
  // The word at a random place of the paragraph.
  const at = Math.floor(edit.at * text.length);
  let start = at;
  while (start > 0 && text[start - 1] !== " ") start--;
  let end = at;
  while (end < text.length && text[end] !== " ") end++;
  if (end > start)
    $alignSelectionFormat($selectIn([index], start, end)).formatText("bold");
  return undefined;
}
