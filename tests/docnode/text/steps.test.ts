import { Doc, type JsonDoc, type Operations } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { batchOf, config, enter, paragraph, texts, textDoc } from "./utils.js";

/**
 * A document whose paragraphs "Hola mundo" and "b" are more than 10,000
 * clocks below the ids it makes next: a long text comes after them.
 */
function largeDoc() {
  const doc = textDoc();
  const old = paragraph(doc, "Hola mundo");
  const b = paragraph(doc, "b");
  paragraph(doc, "x".repeat(10_000));
  doc.forceCommit();
  return { doc, old, b };
}

/** Whether a replica loaded before `batch` ends where `doc` is after it. */
function appliesAsIs(doc: Doc, before: JsonDoc, batch: Operations) {
  const replica = Doc.fromJSON({ ...config, id: doc.root.id }, before);
  replica.applyOperations(batch);
  replica.forceCommit();
  expect(texts(replica)).toStrictEqual(texts(doc));
  expect(replica.toJSON()).toStrictEqual(doc.toJSON());
}

describe("a batch far from the head steps", () => {
  test("after a node far below the head, each one is a step from the one before", () => {
    const { doc, old } = largeDoc();
    const before = structuredClone(doc.toJSON());
    const batch = batchOf(doc, () => enter(doc, old, 4));
    // "Hola mundo" is 10,014 clocks below the new paragraph (1). "b" is 11
    // after it (`-1 - 2 * 11`). The `7` names the text of " mundo" first:
    // the one of "Hola mundo", 11 back (`-1 - (2 * 11 - 1)`). " mundo" goes
    // from 5 ahead of that to 5 ahead again (`-1 - 2 * 5`, twice). As
    // distances from the head: -10003, -10014, -10009 and -10004.
    expect(batch.slice(1)).toStrictEqual([
      ...[4, "p", 0, -10014, -23],
      ...[7, "-22,body", -11, -11, [1, "body"]],
    ]);
    appliesAsIs(doc, before, batch);
  });

  test("once it steps, a node near the head is a positive number after the new ones", () => {
    const { doc, old } = largeDoc();
    const recent = paragraph(doc);
    doc.forceCommit();
    const before = structuredClone(doc.toJSON());
    const batch = batchOf(doc, () => {
      const inserted = enter(doc, old, 10);
      recent.move(inserted, "after");
    });
    // The new paragraph (1) is the only id of the count: the empty
    // paragraph, the one before the head, is `1 + 1 + zigzag(-1)`, and "b"
    // is the same node as the step before (`-1`).
    expect(batch.slice(1)).toStrictEqual([
      ...[4, "p", 0, -10015, -23],
      ...[2, 3, 0, 0, 1, -1],
    ]);
    appliesAsIs(doc, before, batch);
  });

  test("once it steps, a node above the head is a positive number too", () => {
    const { doc, old } = largeDoc();
    const [recent, newer] = [paragraph(doc), paragraph(doc)];
    doc.forceCommit();
    const before = structuredClone(doc.toJSON());
    const batch = batchOf(doc, () => {
      recent.move(old, "after");
      newer.move(recent.next!, "before");
    });
    // The head is `recent`, which the batch moves: it inserts nothing. The
    // node after it is `1 + zigzag(1)`.
    expect(batch.slice(1)).toStrictEqual([
      ...[2, 1, 0, 0, -10014, -23],
      ...[2, 3, 0, 0, 1, -1],
    ]);
    appliesAsIs(doc, before, batch);
  });
});
