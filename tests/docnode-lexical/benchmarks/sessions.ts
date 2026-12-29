import { $getRoot, $isElementNode } from "lexical";
import { peerOf } from "./cases.js";
import { $alignSelectionFormat, $selectIn, type PeerName } from "./editing.js";
import {
  $execCommand,
  $initParagraphs,
  WORDS,
  makeRandom,
  textOf,
  timesIn,
  type RandomCommand,
} from "./histories.js";
import type { Subject } from "./subject.js";

/**
 * The "Randomized sessions" of Gerard Rovira's comparison page: two people
 * make 6 edits each while offline, then both sync, once. Documents of 1 to
 * 50 paragraphs, two mixes of edits, 75 seeds for each, both server orders:
 * 1,800 sessions. A typed word is kept when it is in the final document
 * exactly once.
 *
 * The page does not give its seeds, how often an edit is Enter or bold, or
 * where they go. Here: 60 % type a unique word, 20 % Enter and 20 % bold a
 * word, each in a random place (never inside a word typed in the session).
 */
type Mix = "typing" | "typing, Enter and bold";
const MIXES: Mix[] = ["typing", "typing, Enter and bold"];
const PARAGRAPHS = [1, 2, 5, 10, 25, 50];
/** Seeds per point in CI. Gerard's page has 75 (`SEEDS=75`). */
export const CI_SEEDS = 10;
const EDITS = 6;
const AB: ("a" | "b")[] = ["a", "b"];
const ORDERS: PeerName[][] = [AB, ["b", "a"]];

/** Every point of Gerard's chart, with its name: a mix of edits and a number of paragraphs. */
export const POINTS = MIXES.flatMap((mix) =>
  PARAGRAPHS.map((paragraphs): [string, Point] => [
    `${paragraphs} paragraphs, ${mix}`,
    { mix, paragraphs },
  ]),
);
type Point = { mix: Mix; paragraphs: number };

type SessionEdit = Extract<RandomCommand, { kind: "type" | "enter" | "bold" }>;

function generateSession({ mix, paragraphs }: Point, seed: number) {
  const random = makeRandom(
    seed * 7919 + paragraphs * 31 + MIXES.indexOf(mix) * 7,
  );
  const sentence = () =>
    Array.from(
      { length: 5 + random.int(6) },
      () => WORDS[random.int(WORDS.length)]!,
    ).join(" ");
  let words = 0;
  const edit = (peer: PeerName): SessionEdit => {
    const roll = mix === "typing" ? 0 : random.next();
    const p = random.next();
    const at = random.next();
    if (roll < 0.6)
      return { kind: "type", token: `T${peer}${words++}_`, p, at };
    return roll < 0.8
      ? { kind: "enter", p, at }
      : { kind: "bold", p, at, len: 0 };
  };
  const edits = (peer: PeerName) =>
    Array.from({ length: EDITS }, () => edit(peer));
  return {
    paragraphs: Array.from({ length: paragraphs }, sentence),
    edits: { a: edits("a"), b: edits("b") },
  };
}

/** Makes the edit in the current editor. Returns the word it typed, if any. */
function $execEdit(edit: SessionEdit) {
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

/** One session in one server order: the typed words, how many are kept, lost or duplicated, and whether both editors agree. */
async function playSession(
  subject: Subject,
  point: Point,
  seed: number,
  order: PeerName[],
) {
  const { paragraphs, edits } = generateSession(point, seed);
  const session = await subject.createSession(
    () => $initParagraphs(paragraphs),
    AB,
  );
  try {
    const typed: string[] = [];
    session.offline();
    for (const name of AB)
      for (const edit of edits[name]) {
        peerOf(session, name).edit(() => {
          const word = $execEdit(edit);
          if (word !== undefined) typed.push(word);
        });
        await session.settle();
      }
    await session.sync(order);
    const views = AB.map((name) => peerOf(session, name).view());
    const text = textOf(views[0]!);
    const times = typed.map((word) => timesIn(text, word));
    return {
      converged:
        views[0]!.describe === views[1]!.describe &&
        session.errors().length === 0,
      words: typed.length,
      kept: times.filter((count) => count === 1).length,
      lost: times.filter((count) => count === 0).length,
      duplicated: times.filter((count) => count > 1).length,
    };
  } finally {
    session.dispose();
  }
}

/**
 * Seeds 1 to `seeds` of a point, each in both server orders: how many
 * sessions converge, and the typed words kept, lost and duplicated. Also
 * the sessions with a problem, for the message of a failing test.
 */
export async function playPoint(subject: Subject, point: Point, seeds: number) {
  const total = {
    sessions: 0,
    converged: 0,
    words: 0,
    kept: 0,
    lost: 0,
    duplicated: 0,
  };
  const problems: string[] = [];
  for (let seed = 1; seed <= seeds; seed++)
    for (const order of ORDERS) {
      total.sessions++;
      const where = `seed ${seed}, ${order.join(">")}`;
      let result;
      try {
        result = await playSession(subject, point, seed, order);
      } catch (error) {
        // It counts as a session that does not converge.
        problems.push(`${where}: ${String(error)}`);
        continue;
      }
      if (result.converged) total.converged++;
      total.words += result.words;
      total.kept += result.kept;
      total.lost += result.lost;
      total.duplicated += result.duplicated;
      if (!result.converged || result.kept < result.words)
        problems.push(`${where}: ${JSON.stringify(result)}`);
    }
  return { total, problems };
}
