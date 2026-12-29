import {
  Doc,
  type Operations,
  crdt,
  defineNode,
  defineState,
} from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { batchesOf } from "../../text/utils.js";

type Names = { first?: string | undefined; last?: string | undefined };

const isNames = (json: unknown): json is Names =>
  typeof json === "object" && json !== null;

/** A number in an object that JSON writes as the number alone. */
const boxOf = (value: number) => ({ value, toJSON: () => value });

const Person = defineNode({
  type: "person",
  state: {
    names: defineState({ fromJSON: (json) => (isNames(json) ? json : {}) }),
    age: defineState({
      fromJSON: (json) => boxOf(typeof json === "number" ? json : 0),
      toJSON: (age) => age.toJSON(),
    }),
  },
});

/** A document with a person, committed, and another replica that has it. */
function replicas() {
  const own = { type: "root", mode: crdt(), extensions: [{ nodes: [Person] }] };
  const undoManager = { maxUndoSteps: 9, mergeInterval: 0 };
  const doc = new Doc({ ...own, undoManager });
  const person = doc.createNode(Person);
  doc.root.append(person);
  doc.forceCommit();
  const other = Doc.fromJSON({ ...own, id: doc.root.id }, doc.toJSON());
  other.forceCommit();
  /** The other one gets what `edit` makes, not as JSON: what it has there. */
  const send = (edit: () => void) => {
    const batches: Operations[] = batchesOf(doc, edit);
    for (const batch of batches) other.applyOperations(batch);
    const node = other.root.first;
    if (!node?.is(Person)) throw new Error("not a person");
    return node.state;
  };
  return { doc, person, send };
}

describe("crdt(), a value that the app sets", () => {
  test.each([
    ["in the document", true],
    ["out of it", false],
  ])("is the one that it gets back, of a node %s", (_, isAttached) => {
    const { doc, person } = replicas();
    const { state } = isAttached ? person : doc.createNode(Person);
    const names = { last: "b", first: undefined };
    const age = boxOf(42);
    state.names.set(names);
    state.age.set(age);
    expect(state.names.get()).toBe(names);
    expect(state.age.get()).toBe(age);
  });

  test("gets to a replica that takes the operations as they are", () => {
    const { person, send } = replicas();
    const { names, age } = send(() => {
      person.state.names.set({ first: undefined, last: "b" });
      person.state.age.set(boxOf(42));
    });
    expect(names.get()).toStrictEqual({ first: undefined, last: "b" });
    expect(age.get().value).toBe(42);
  });

  test("that is set again is no change, nor a step to undo", async () => {
    const { doc, person } = replicas();
    await Promise.resolve();
    const names = { first: undefined, last: "b" };
    const set = () => person.state.names.set(names);
    expect(batchesOf(doc, set)).toHaveLength(1);
    await Promise.resolve();
    expect(batchesOf(doc, set)).toHaveLength(0);
    doc.undoManager.undo();
    expect(person.state.names.get()).toStrictEqual({});
  });
});
