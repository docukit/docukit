// Documents and measurement sessions, the same for every subject. Everything comes from a fixed seed and depends on no
// subject. Ported from the research harness (fair-comparison/documents.ts), unchanged.
import { makeRandom } from "./randomized.ts";

const WORDS =
  "the a one this that every small large early later quiet bright warm cold new old clear strong short long report team product customer budget meeting quarter market growth revenue release update review design plan change feature decision result number goal issue question answer summary document paragraph sentence editor comment draft version history record system service server client browser network people company project schedule deadline morning evening today tomorrow because although while before after during however therefore also often usually sometimes never always really very quite".split(
    " ",
  );

type Random = ReturnType<typeof makeRandom>;

function sentence(random: Random): string {
  const count = 8 + random.int(12);
  const words = Array.from(
    { length: count },
    () => WORDS[random.int(WORDS.length)] ?? "report",
  );
  const first = words[0] ?? "the";
  words[0] = first.charAt(0).toUpperCase() + first.slice(1);
  return `${words.join(" ")}.`;
}

function paragraph(random: Random): string {
  const sentences = 1 + random.int(4);
  return Array.from({ length: sentences }, () => sentence(random)).join(" ");
}

/** Realistic text of an exact length. */
export function textOfLength(length: number, seed: number): string {
  const random = makeRandom(seed);
  let text = "";
  while (text.length < length) text += `${sentence(random)} `;
  return text.slice(0, length);
}

export function makeDocument(paragraphs: number, seed: number): string[] {
  const random = makeRandom(seed);
  return Array.from({ length: paragraphs }, () => paragraph(random));
}

export type SessionEdit =
  | { kind: "type"; p: number; at: number; letter: string }
  | { kind: "delete"; p: number; at: number }
  | { kind: "bold"; p: number; at: number; len: number }
  | { kind: "enter"; p: number; at: number }
  | { kind: "backspace"; p: number };

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

/** The seeded session: the same 10,000 edits for everyone. */
export function makeSession(edits: number, seed: number): SessionEdit[] {
  const random = makeRandom(seed);
  return Array.from({ length: edits }, (): SessionEdit => {
    const p = random.next();
    const at = random.next();
    const roll = random.next();
    if (roll < 0.6) {
      return {
        kind: "type",
        p,
        at,
        letter: LETTERS.charAt(random.int(LETTERS.length)),
      };
    }
    if (roll < 0.85) return { kind: "delete", p, at };
    if (roll < 0.95) return { kind: "bold", p, at, len: random.next() };
    if (roll < 0.98) return { kind: "enter", p, at };
    return { kind: "backspace", p };
  });
}

export type ChurnEdit =
  | { kind: "insert"; at: number; letter: string }
  | { kind: "delete"; at: number };

/** Many scattered edits in one paragraph, keeping the length near the original. */
export function makeChurn(edits: number, seed: number): ChurnEdit[] {
  const random = makeRandom(seed);
  return Array.from({ length: edits }, (_, index): ChurnEdit => {
    const at = random.next();
    if (index % 2 === 0) {
      return {
        kind: "insert",
        at,
        letter: LETTERS.charAt(random.int(LETTERS.length)),
      };
    }
    return { kind: "delete", at };
  });
}
