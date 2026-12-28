import { operationsSince, versionOf, type Doc } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { randomBelow } from "../../../utils/random.js";
import { seedCount, seedTimeout } from "../../../utils/seeds.js";
import { first, orderedServer, paragraph } from "../../text/utils.js";

// Without moves, the letters of a text of `crdt()` go where Fugue puts them
// (Weidner and Kleppmann, "The Art of the Fugue", arXiv 2305.00583,
// Algorithm 1). `Fugue` is that algorithm as the paper writes it: slow and
// simple, and it knows nothing of DocNode.

type Letter = {
  id: string;
  text: string;
  isDeleted: boolean;
  /** The letter that it is a child of: none for the root of the tree. */
  parent: string | undefined;
  side: "left" | "right";
};

class Fugue {
  private _letters = new Map<string, Letter>();

  /** The letters, also the deleted ones: left children, letter, right ones. */
  private _all(parent?: Letter): Letter[] {
    const childrenOn = (side: Letter["side"]) =>
      [...this._letters.values()]
        .filter((it) => it.parent === parent?.id && it.side === side)
        // The paper only asks for one order of the ids: here, newest first.
        .sort((a, b) => (sessionOf(a.id) < sessionOf(b.id) ? 1 : -1))
        .flatMap((child) => this._all(child));
    return [
      ...childrenOn("left"),
      ...(parent ? [parent] : []),
      ...childrenOn("right"),
    ];
  }
  private _visible() {
    return this._all().filter((letter) => !letter.isDeleted);
  }
  insert(index: number, id: string, text: string) {
    const all = this._all();
    const left = index === 0 ? undefined : this._visible()[index - 1];
    const next = all[left ? all.indexOf(left) + 1 : 0];
    const isTaken = [...this._letters.values()].some(
      ({ parent, side }) => parent === left?.id && side === "right",
    );
    const place = isTaken
      ? { parent: next!.id, side: "left" as const }
      : { parent: left?.id, side: "right" as const };
    this._letters.set(id, { id, text, isDeleted: false, ...place });
  }
  delete(index: number) {
    this._visible()[index]!.isDeleted = true;
  }
  /** Gets all that `other` has. */
  receive(other: Fugue) {
    for (const [id, letter] of other._letters) {
      const own = this._letters.get(id);
      if (!own) this._letters.set(id, { ...letter });
      else own.isDeleted ||= letter.isDeleted;
    }
  }
  get() {
    return this._visible()
      .map(({ text }) => text)
      .join("");
  }
}

const sessionOf = (id: string) => id.slice(0, id.lastIndexOf("."));

/**
 * A random history of three people who type and delete letters in one text,
 * and now and then get what another one has. Returns what each one sees at
 * the end, in DocNode and in Fugue.
 */
function textsOf(seed: number, edits: number) {
  const random = randomBelow(seed);
  const { replica } = orderedServer((doc) => paragraph(doc));
  const people = [replica(), replica(), replica()].map((doc) => ({
    doc,
    fugue: new Fugue(),
  }));
  type Person = (typeof people)[number];
  const bodyOf = (doc: Doc) => first(doc).state.body;
  const sync = (from: Person, to: Person) => {
    to.doc.applyOperations(operationsSince(from.doc, versionOf(to.doc)));
    to.doc.forceCommit();
    to.fugue.receive(from.fugue);
  };
  for (let i = 0; i < edits; i++) {
    const { doc, fugue } = people[random(3)]!;
    const body = bodyOf(doc);
    // The start of the text is where most of the special cases are.
    const index = random(3) === 0 ? 0 : random(body.length + 1);
    if (index < body.length && random(3) === 0) {
      body.delete(index, 1);
      fugue.delete(index);
    } else {
      const letter = String.fromCharCode(97 + (i % 26));
      body.insert(index, letter);
      fugue.insert(index, body.idAt(index), letter);
    }
    doc.forceCommit();
    const from = random(3);
    if (random(3) === 0) sync(people[from]!, people[(from + 1) % 3]!);
  }
  // Each one gets all.
  for (const from of [...people, ...people])
    for (const to of people) if (to !== from) sync(from, to);
  return {
    docNode: people.map(({ doc }) => bodyOf(doc).get()),
    fugue: people.map(({ fugue }) => fugue.get()),
  };
}

describe("the letters of crdt()", () => {
  test(
    "without moves, go where Fugue puts them",
    { timeout: seedTimeout(8000) },
    () => {
      for (let seed = 1; seed <= seedCount(500); seed++) {
        const { docNode, fugue } = textsOf(seed, 15);
        expect(docNode, `seed ${seed}`).toStrictEqual(fugue);
      }
    },
  );
});
