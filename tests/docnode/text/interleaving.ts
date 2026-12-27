import type { Doc, Operations } from "@docukit/docnode";
import {
  Paragraph,
  exchange,
  first,
  ordersOf,
  orderedServer,
  paragraph,
  texts,
} from "./utils.js";
import { isCrdt } from "../../utils/mode.js";

/** What people write: letters in a text, or paragraphs of a letter each. */
export const kinds = ["letters", "paragraphs"] as const;
type Kind = (typeof kinds)[number];

/** `letter` at `index`, in an edit of its own. */
function put(doc: Doc, kind: Kind, index: number, letter: string) {
  if (kind === "letters") first(doc).state.body.insert(index, letter);
  else {
    const node = doc.createNode(Paragraph);
    node.state.body.insert(0, letter);
    let left = index > 0 ? doc.root.first : undefined;
    for (let i = 1; i < index; i++) left = left?.next;
    if (left) left.insertAfter(node);
    else doc.root.prepend(node);
  }
  doc.forceCommit();
}

/** Writes `word` from `index` on. */
type Write = (doc: Doc, kind: Kind, index: number, word: string) => void;

const forwards: Write = (doc, kind, index, word) => {
  for (const [i, letter] of [...word].entries())
    put(doc, kind, index + i, letter);
};
const backwards: Write = (doc, kind, index, word) => {
  for (const letter of [...word].reverse()) put(doc, kind, index, letter);
};

/** How one person writes a word, a letter in each edit. */
export const ways = {
  /** Each letter after the one before, as people type. */
  forwards,
  /** Each letter before the last one. */
  backwards,
  /** The first letter, and then the others backwards after it. */
  "backwards after a letter": (doc, kind, index, word) => {
    put(doc, kind, index, word[0]!);
    backwards(doc, kind, index + 1, word.slice(1));
  },
  /** The end, and then the start before it. */
  "the end first": (doc, kind, index, word) => {
    forwards(doc, kind, index, word.slice(2));
    forwards(doc, kind, index, word.slice(0, 2));
  },
} satisfies Record<string, Write>;
export type Way = keyof typeof ways;
export const wayNames = Object.keys(ways).filter(
  (name): name is Way => name in ways,
);

/** The first edit of each one, then the second one of each, and so on. */
const inTurns = (sent: Operations[][]) =>
  Array.from({ length: Math.max(...sent.map((own) => own.length)) }, (_, i) =>
    sent.flatMap((own) => own.slice(i, i + 1)),
  ).flat();

/** How a person writes a word. */
export type Person = [way: Way, word: string];

type Options = {
  /** The first person wrote `start`: else it is of none of them. */
  isOwn?: boolean;
  /** Also one edit of each person in turns. */
  isLive?: boolean;
};

/**
 * People write a word each at the same time, all in the middle of `start`, and
 * a replica gets the edits: those of each person together, in every order.
 * Without a server also with each person's clock ahead of the others. Returns
 * the texts that it can end with.
 */
export function atTheSamePlace(
  kind: Kind,
  start: string,
  people: Person[],
  { isOwn = false, isLive = isCrdt() }: Options = {},
) {
  const ends = new Set<string>();
  for (const ahead of isCrdt() ? [-1, ...people.keys()] : [-1]) {
    const { replica, edit } = orderedServer((doc) => {
      if (kind === "letters") paragraph(doc, isOwn ? "" : start);
      else if (!isOwn) for (const letter of start) paragraph(doc, letter);
    });
    const docs = people.map(() => replica());
    const before = isOwn
      ? edit(docs[0]!, (doc) => forwards(doc, kind, 0, start))
      : [];
    for (const doc of docs.slice(1)) exchange([doc, before]);
    const sent = people.map(([way, word], person) =>
      edit(docs[person]!, (doc) => {
        for (let i = 0; person === ahead && i < 10; i++) {
          first(doc).state.title.set(`${i}`);
          doc.forceCommit();
        }
        ways[way](doc, kind, start.length / 2, word);
      }),
    );
    for (const order of ordersOf(sent))
      for (const batches of isLive
        ? [order.flat(), inTurns(order)]
        : [order.flat()]) {
        const doc = replica();
        for (const batch of [...before, ...batches]) doc.applyOperations(batch);
        doc.forceCommit();
        ends.add(texts(doc).join(""));
      }
  }
  return [...ends];
}
