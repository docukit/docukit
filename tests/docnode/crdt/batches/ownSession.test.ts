import { crdt, Doc } from "@docukit/docnode";
import { describe, expect, test, vi } from "vitest";
import {
  config,
  exchange,
  first,
  loading,
  orderedServer,
  paragraph,
  textDoc,
  texts,
  withSession,
} from "../../text/utils.js";

describe("crdt(), ids of the session of the replica, which it did not make", () => {
  const sessionOf = (doc: Doc) => paragraph(doc).id.split(".")[0];

  /**
   * Two replicas of a paragraph that got the same session (see `NodeIds`):
   * the second applies what the first sends, and takes a new session.
   */
  function twins(edit: (doc: Doc) => void) {
    const { server, edit: editOf } = orderedServer(
      (doc) => paragraph(doc, "abc"),
      true,
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    // Not the session of `server`, which is of zeros: a load avoids that one.
    const random = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementation((array) => {
        if (array instanceof Uint32Array) array.fill(1);
        return array;
      });
    const replica = () => {
      const doc = Doc.fromJSON(
        { ...config, mode: crdt(), id: server.root.id },
        server.toJSON(),
      );
      doc.forceCommit();
      return doc;
    };
    const [docA, docB] = [replica(), replica()];
    now.mockRestore();
    random.mockRestore();
    for (const batch of editOf(docA, edit)) docB.applyOperations(batch);
    docB.forceCommit();
    expect(texts(docB)).toStrictEqual(texts(docA));
    expect(sessionOf(docB)).not.toBe(sessionOf(docA));
  }

  test("in letters typed", () => {
    twins((doc) => first(doc).state.body.insert(0, "xy"));
  });

  test("in a move of letters", () => {
    twins((doc) => {
      const { body } = first(doc).state;
      body.moveTo(2, 1, body, 0);
    });
  });

  test.each([
    ["in what another one loads, takes a new one", 1, false],
    ["that it made, in what another one loads, keeps it", 2, true],
  ])("%s", (_, session, isKept) => {
    const a = withSession(1, () => textDoc({}, true));
    const b = withSession(session, () => textDoc({ id: a.root.id }, true));
    const own = sessionOf(a);
    a.forceCommit();
    if (isKept) exchange([b, loading(a).sent]);
    for (let i = 0; i < 3; i++) paragraph(b);
    b.forceCommit();
    exchange([a, loading(b).sent]);
    expect(sessionOf(a) === own).toBe(isKept);
  });
});
