import {
  makeRandom,
  textOfLength,
} from "../../../docnode-lexical/benchmarks/documents.js";
import type { CrdtFactory } from "./crdts.js";
import { seededIds, withSeededIds } from "./seeded.js";
import { editingTrace } from "./trace.js";

/**
 * The saved size (uncompressed) of documents that live long: they are closed
 * and opened many times while people edit them. The numbers of the docs and
 * of the 0.5 blog post.
 */
const ignore = () => undefined;

/** The document is closed and opened every `every` edits. */
function reopening(factory: CrdtFactory) {
  let crdt = factory.create(ignore);
  return {
    get: () => crdt,
    reopen: () => {
      crdt = factory.load(ignore, crdt.getEncodedState());
    },
  };
}
const saved = ({ get }: ReturnType<typeof reopening>) =>
  get().getEncodedState().length;

const LENGTH = 10_000;
const WORDS_PER_SESSION = 200;
const LETTERS = "etaoinshrdlucmfwypvbgkqjxz";

/**
 * A text of 10,000 letters that never gets longer: its words are replaced,
 * letter by letter (backspace, then type). Each session opens the saved
 * document and replaces 200 words in one area of 500 letters. `to` replaces
 * words up to that number, from where the last call stopped, and gives the
 * size then: steps that each fit in one test.
 */
export function replacedWordsInSteps(factory: CrdtFactory) {
  const seeded = seededIds();
  const random = makeRandom(99);
  let doc: ReturnType<typeof reopening> | undefined;
  let area = 0;
  let words = 0;
  return {
    to: (point: number) =>
      seeded(() => {
        if (!doc) {
          doc = reopening(factory);
          doc.get().insertText(0, textOfLength(LENGTH, 7));
        }
        for (; words < point; words++) {
          if (words % WORDS_PER_SESSION === 0) {
            doc.reopen();
            area = random.int(LENGTH - 600);
          }
          const length = 3 + random.int(6);
          const at = area + random.int(500);
          for (let i = length - 1; i >= 0; i--) doc.get().deleteText(at + i, 1);
          for (let i = 0; i < length; i++)
            doc.get().insertText(at + i, LETTERS[random.int(LETTERS.length)]!);
        }
        return { words, bytes: saved(doc) };
      }),
  };
}

/** `replacedWordsInSteps` in one run: the size after each number of `points`. */
export const replacedWords = (factory: CrdtFactory, points: number[]) => {
  const steps = replacedWordsInSteps(factory);
  return points.map((point) => steps.to(point));
};

/**
 * The paper of B4 (260,000 edits), closed and opened every 2,000 edits: its
 * size at the end, and after its whole text is deleted.
 */
export const paperInSessions = (factory: CrdtFactory) =>
  withSeededIds(() => {
    const { positions, deletes, inserts, finalText } = editingTrace();
    const doc = reopening(factory);
    let index = 0;
    for (let i = 0; i < positions.length; i++) {
      if (i % 2000 === 0) doc.reopen();
      index += positions[i]!;
      if (deletes[i]! > 0) doc.get().deleteText(index, deletes[i]!);
      if (inserts[i]) doc.get().insertText(index, inserts[i]!);
    }
    if (doc.get().getText() !== finalText) throw new Error("another text");
    const bytes = saved(doc);
    doc.get().deleteText(0, finalText.length);
    return { bytes, emptied: saved(doc) };
  });
