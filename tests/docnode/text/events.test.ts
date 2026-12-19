import { Doc, type Diff } from "@docukit/docnode";
import { describe, expect, test } from "vitest";
import { getPrevError } from "../utils.js";
import {
  first,
  inMode,
  modes,
  orderedServer,
  Paragraph,
  paragraph,
} from "./utils.js";

/** `text` with `delta` applied, as an editor would apply it. */
function applyDelta(
  text: string,
  delta: ({ retain: number } | { insert: string } | { delete: number })[],
) {
  let out = "";
  let at = 0;
  for (const op of delta) {
    if ("retain" in op) out += text.slice(at, (at += op.retain));
    else if ("insert" in op) out += op.insert;
    else at += op.delete;
  }
  return out + text.slice(at);
}

describe.each(modes)("text events in %s", (_, isCrdt) => {
  const { config, docWithParagraph } = inMode(isCrdt);

  test("changes() has the change of the transaction as one delta", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "Hola mundo");
    doc.forceCommit();
    body.delete(4, 6);
    body.insert(4, "!");
    body.set("¡Hola!");
    // One delta over "Hola mundo": inserts before the deletes at a place.
    expect(body.changes()).toStrictEqual([
      { insert: "¡" },
      { retain: 4 },
      { insert: "!" },
      { delete: 6 },
    ]);
    doc.forceCommit();
    expect(body.changes()).toStrictEqual([]);
  });

  test("a change of a text puts its node in diff.updated, and fires the change event", () => {
    const { doc, node, body } = docWithParagraph();
    const diffs: Diff[] = [];
    doc.onChange(({ diff }) => diffs.push(diff));
    body.insert(0, "a");
    doc.forceCommit();
    expect([...diffs[0]!.updated]).toStrictEqual([node.id]);
    // A node inserted in the transaction is in diff.inserted only.
    const other = paragraph(doc, "b");
    other.state.body.insert(1, "c");
    doc.forceCommit();
    expect([...diffs[1]!.inserted]).toStrictEqual([other.id]);
    expect(diffs[1]!.updated.size).toBe(0);
  });

  test("getPrev() rebuilds the text at the start of the transaction", () => {
    const { doc, node, body } = docWithParagraph();
    body.insert(0, "Hola mundo");
    doc.forceCommit();
    expect(() => body.getPrev()).toThrowError(getPrevError);
    body.delete(4, 6);
    body.set("¡Hola!");
    expect(body.getPrev()).toStrictEqual([true, "Hola mundo"]);
    doc.forceCommit();
    body.insert(0, "x");
    body.delete(0, 1);
    expect(body.getPrev()).toStrictEqual([false, "¡Hola!"]);
    doc.forceCommit();
    node.state.bold.set(true);
    expect(body.getPrev()).toStrictEqual([false, "¡Hola!"]);
  });

  test("setting a key back keeps the node updated if its text changed", () => {
    const { doc, node, body } = docWithParagraph();
    node.state.title.set("t");
    body.insert(0, "a");
    node.state.title.set("");
    expect(doc["_diff"].updated.has(node.id)).toBe(true);
    doc.forceCommit();
    node.state.title.set("t");
    node.state.title.set("");
    expect(doc["_diff"].updated.has(node.id)).toBe(false);
  });

  test("remote changes are in changes() too", () => {
    const { replica, edit } = orderedServer(
      (doc) => paragraph(doc, "ab"),
      isCrdt,
    );
    const [docA, docB] = [replica(), replica()];
    const batches = edit(docA, () => {
      first(docA).state.body.insert(1, "X");
      first(docA).state.body.delete(0, 1);
    });
    const changes: unknown[] = [];
    docB.onChange(({ diff }) =>
      diff.updated.forEach((id) => {
        const node = docB.getNodeById(id);
        if (node?.is(Paragraph)) changes.push(...node.state.body.changes());
      }),
    );
    docB.applyOperations(batches[0]!);
    docB.forceCommit();
    expect(changes).toStrictEqual([{ insert: "X" }, { delete: 1 }]);
  });

  test("normalize listeners see the changes", () => {
    const seen: unknown[] = [];
    const doc = new Doc({
      ...config,
      extensions: [
        ...config.extensions,
        {
          register: (doc) =>
            doc.onNormalize(({ diff }) =>
              diff.updated.forEach((id) => {
                const node = doc.getNodeById(id);
                if (node?.is(Paragraph)) seen.push(node.state.body.changes());
              }),
            ),
        },
      ],
    });
    const node = paragraph(doc);
    doc.forceCommit();
    node.state.body.insert(0, "a");
    doc.forceCommit();
    // Strict mode normalizes twice.
    expect(seen).toStrictEqual([[{ insert: "a" }], [{ insert: "a" }]]);
  });

  test("the delta of many edits turns the text at the start into the text now", () => {
    const { doc, body } = docWithParagraph();
    body.insert(0, "a".repeat(40));
    doc.forceCommit();
    // Edits near and far from the one before, over new and kept letters.
    let seed = 1;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % n;
    };
    for (let i = 0; i < 300; i++) {
      const index = random(body.length + 1);
      const length = Math.min(random(6), body.length - index);
      if (random(2) === 0 || length === 0)
        body.insert(index, "xyz".slice(random(3)));
      else body.delete(index, length);
    }
    const [, prev] = body.getPrev();
    expect(applyDelta(prev, body.changes())).toBe(body.get());
    // Typing at the end, and deleting past the letters typed in it.
    doc.forceCommit();
    const start = body.get();
    body.insert(body.length, "12");
    body.insert(body.length, "3");
    body.delete(body.length - 5, 5);
    expect(applyDelta(start, body.changes())).toBe(body.get());
    expect(body.changes().at(-1)).toStrictEqual({ delete: 2 });
  });
});
