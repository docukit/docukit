import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import { seedMetadata } from "../metadataUtils.js";
import { commitEdits, runWorkerClient, testWrapper } from "./utils.js";
import "./serverCommands.js";

const deleted = { status: "error", error: { type: "DocDeleted" } };

test("a committed deletion reaches a subscribed device and its disconnected tab", async () => {
  await testWrapper(async ({ docId, reference, otherTab, otherDevice }) => {
    await reference.loadDoc();
    commitEdits(reference, ["saved"]);
    await reference.assertIDBDoc({ doc: ["saved"], ops: [] });
    await otherTab.loadDoc();
    await otherDevice.loadDoc({ createIfMissing: false });
    otherTab.disconnect();
    await commands.deleteServerDoc(docId);
    for (const { client } of [reference, otherTab, otherDevice]) {
      const query = client.getDocObserver({
        id: docId,
        type: "test",
        createIfMissing: true,
      });
      await expect.poll(query.getSnapshot).toMatchObject(deleted);
      expect(query.getSnapshot().data).toBeUndefined();
      const { provider } = await client["_localPromise"];
      await provider.transaction("readonly", async (ctx) => {
        expect(await ctx.getSerializedDoc({ docId })).toBeUndefined();
        expect(await ctx.getOperations({ docId })).toStrictEqual([]);
      });
      expect(
        await client.recoverDeletedDoc({
          docId,
          newDocId: crypto.randomUUID(),
        }),
      ).toStrictEqual([]);
    }
    otherTab.connect();
    await expect.poll(() => otherTab.client["_socket"].connected).toBe(true);
    expect(
      otherTab.client.getDocObserver({ id: docId, type: "test" }).getSnapshot(),
    ).toMatchObject(deleted);
  });
});

test("a first upload after deletion becomes a detached recovery copy, even after restart", async () => {
  await testWrapper(async ({ docId, reference, addNewDevice, otherDevice }) => {
    reference.disconnect();
    await reference.loadDoc();
    commitEdits(reference, ["unsent"]);
    await reference.assertIDBDoc({ doc: [], ops: ["unsent"] });
    await commands.deleteServerDoc(docId);
    reference.connect();
    const args = { id: docId, type: "test", createIfMissing: true };
    await expect
      .poll(reference.client.getDocObserver(args).getSnapshot)
      .toMatchObject(deleted);
    const { identity } = await reference.client["_localPromise"];
    const reload = await addNewDevice(identity.userId);
    reload.disconnect();
    await expect(reload.loadDoc()).rejects.toMatchObject({
      type: "DocDeleted",
    });
    const recovery = { docId, newDocId: "01kfpgjsabrpdcw0qgh5evhy2n" };
    const [copy] = await reload.client.recoverDeletedDoc(recovery);
    expect(copy?.root.id).toBe(recovery.newDocId);
    expect(JSON.stringify(copy?.toJSON())).toContain("unsent");
    expect(copy?.undoManager.canUndo()).toBe(false);
    expect(await otherDevice.client.recoverDeletedDoc(recovery)).toStrictEqual(
      [],
    );
    await reload.client.discardDeletedDocRecovery({ docId });
    expect(await reload.client.recoverDeletedDoc(recovery)).toStrictEqual([]);
    copy?.dispose();
  });
});

test.each(["request", "response"] as const)(
  "a delayed sync %s cannot recreate a deleted document or acknowledge local edits",
  async (stage) => {
    await testWrapper(async ({ docId, reference }) => {
      await reference.loadDoc();
      commitEdits(reference, ["original"]);
      await reference.assertIDBDoc({ doc: ["original"], ops: [] });
      const held = reference.holdNextSyncRequest(stage);
      try {
        commitEdits(reference, ["late"]);
        await held.captured;
        await commands.deleteServerDoc(docId);
        const query = reference.client.getDocObserver({
          id: docId,
          type: "test",
        });
        await expect.poll(query.getSnapshot).toMatchObject(deleted);
        held.release();
        await reference.client["_syncQueue"].get(docId)?.settled;
        expect(query.getSnapshot()).toMatchObject(deleted);
        const copies = await reference.client.recoverDeletedDoc({
          docId,
          newDocId: "01kfpgjsabrpdcw0qgh5evhy2n",
        });
        expect(JSON.stringify(copies.map((doc) => doc.toJSON()))).toContain(
          "late",
        );
        for (const copy of copies) copy.dispose();
      } finally {
        held.restore();
      }
    });
  },
);

test("an offline worker reads the terminal marker instead of opening an old document", async () => {
  await testWrapper(async ({ reference, docId }) => {
    await reference.loadDoc();
    await expect.poll(() => reference.client["_syncQueue"].size).toBe(0);
    await commands.deleteServerDoc(docId);
    await expect
      .poll(
        reference.client.getDocObserver({ id: docId, type: "test" })
          .getSnapshot,
      )
      .toMatchObject(deleted);
    const { identity } = await reference.client["_localPromise"];
    await seedMetadata(identity.userId, crypto.randomUUID());
    expect(
      await runWorkerClient({ token: "offline", docId, offline: true }),
    ).toMatchObject({ status: "error", error: "Document deleted" });
  });
});

test("two offline requests survive restart and drain once without opening the document", async () => {
  await testWrapper(async ({ docId, addNewDevice, reference }) => {
    const userId = "owner-" + docId;
    const first = await addNewDevice(userId);
    first.disconnect();
    const intent = { docId, condition: "entry-1" };
    expect(
      await Promise.all([
        first.client.deleteDoc(intent),
        first.client.deleteDoc(intent),
      ]),
    ).toStrictEqual(["pending", "pending"]);
    expect(await first.client.getDeletionStatus(intent)).toBe("pending");
    expect(await reference.client.getDeletionStatus(intent)).toBeUndefined();
    expect(first.reqSpy).not.toHaveBeenCalled();
    const reload = await addNewDevice(userId);
    await expect
      .poll(() => reload.client.getDeletionStatus(intent))
      .toBe("deleted");
    expect(
      reload.reqSpy.mock.calls.filter(([event]) => event === "delete-doc"),
    ).toHaveLength(1);
    expect(await reload.client.deleteDoc(intent)).toBe("deleted");
    expect(await reload.client.getDeletionStatus(intent)).toBe("deleted");
  });
});

test("losing the ACK while closed retries the same request on reconnect", async () => {
  await testWrapper(async ({ docId, addNewDevice }) => {
    const owner = await addNewDevice("owner-" + docId);
    const ackLost = owner.loseNextDeletionAck();
    await owner.client.deleteDoc({ docId });
    await ackLost;
    expect(await owner.client.getDeletionStatus({ docId })).toBe("pending");
    owner.connect();
    await expect
      .poll(() => owner.client.getDeletionStatus({ docId }))
      .toBe("deleted");
    const requests = owner.reqSpy.mock.calls
      .filter(([event]) => event === "delete-doc")
      .map(([, payload]) => payload);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toStrictEqual(requests[0]);
  });
});

test("authorization and a restored trash entry can both veto a queued deletion", async () => {
  await testWrapper(async ({ docId, reference, addNewDevice }) => {
    const owner = await addNewDevice("owner-" + docId);
    await owner.loadDoc();
    commitEdits(owner, ["preserved"]);
    await owner.assertIDBDoc({ doc: ["preserved"], ops: [] });
    for (const { client } of [reference, owner]) {
      client.disconnect();
      await client.deleteDoc({ docId, condition: "expired" });
      client.connect();
      await expect
        .poll(() => client.getDeletionStatus({ docId }))
        .toBe("denied");
    }
    await reference.loadDoc({ createIfMissing: false });
    await reference.assertMemoryDoc(["preserved"]);
    await owner.client.deleteDoc({ docId, condition: "current" });
    await expect
      .poll(() => owner.client.getDeletionStatus({ docId }))
      .toBe("deleted");
    await expect
      .poll(() => reference.client.getDeletionStatus({ docId }))
      .toBe("deleted");
  });
});

test("a provider failure keeps the intent and unsent edits until confirmed on reconnect", async () => {
  await testWrapper(async ({ docId, addNewDevice }) => {
    const owner = await addNewDevice("owner-" + docId);
    owner.disconnect();
    await owner.loadDoc();
    commitEdits(owner, ["unpublished"]);
    const failures: Error[] = [];
    owner.client.on("deletionError", ({ error }) => failures.push(error));
    await owner.client.deleteDoc({ docId, condition: "fail-once" });
    const { provider } = await owner.client["_localPromise"];
    const batches = await provider.transaction("readonly", (ctx) =>
      ctx.getOperations({ docId }),
    );
    expect(batches).toHaveLength(1);
    owner.connect();
    await expect
      .poll(() => failures)
      .toMatchObject([{ type: "DatabaseError" }]);
    expect(await owner.client.getDeletionStatus({ docId })).toBe("pending");
    await owner.assertIDBDoc({ doc: [], ops: ["unpublished"] });
    expect(
      owner.reqSpy.mock.calls.filter(([event]) => event === "sync"),
    ).toHaveLength(0);
    owner.disconnect();
    owner.connect();
    await expect
      .poll(() => owner.client.getDeletionStatus({ docId }))
      .toBe("deleted");
    const [copy] = await owner.client.recoverDeletedDoc({
      docId,
      newDocId: "01kfpgjsabrpdcw0qgh5evhy2p",
    });
    expect(JSON.stringify(copy?.toJSON())).toContain("unpublished");
    copy?.dispose();
  });
});

test("two tabs share delivery of a pending request", async () => {
  await testWrapper(async ({ docId, addNewDevice }) => {
    const first = await addNewDevice("owner-" + docId);
    const second = await addNewDevice("owner-" + docId);
    await Promise.all([
      first.client.deleteDoc({ docId }),
      second.client.deleteDoc({ docId }),
    ]);
    await expect
      .poll(() => second.client.getDeletionStatus({ docId }))
      .toBe("deleted");
    const sent = [
      ...first.reqSpy.mock.calls,
      ...second.reqSpy.mock.calls,
    ].filter(([event]) => event === "delete-doc");
    expect(sent).toHaveLength(1);
  });
});
