import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import { seedMetadata } from "../metadataUtils.js";
import {
  commitEdits,
  expectDeletion,
  runWorkerClient,
  testWrapper,
} from "./utils.js";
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
    for (const { client, assertIDBDoc } of [reference, otherTab, otherDevice]) {
      const query = client.getDocObserver({
        id: docId,
        type: "test",
        createIfMissing: true,
      });
      await expect.poll(query.getSnapshot).toMatchObject(deleted);
      expect(query.getSnapshot().data).toBeUndefined();
      await assertIDBDoc();
      expect(await client.getDeletion({ docId })).toMatchObject({
        status: "deleted",
        copies: [],
      });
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
    const result = await reload.client.getDeletion({ docId });
    if (result?.status !== "deleted")
      throw new Error("Expected committed deletion");
    const [snapshot] = result.copies;
    if (!snapshot) throw new Error("Missing local copy");
    const newId = "01kfpgjsabrpdcw0qgh5evhy2n";
    const copy = reload.client["_docBinding"].deserialize(snapshot, newId);
    expect(copy.root.id).toBe(newId);
    expect(JSON.stringify(copy.toJSON())).toContain("unsent");
    expect(copy.undoManager.canUndo()).toBe(false);
    expect(await otherDevice.client.getDeletion({ docId })).toBeUndefined();
    await result.discard();
    expect(await reload.client.getDeletion({ docId })).toMatchObject({
      status: "deleted",
      copies: [],
    });
    copy.dispose();
  });
});

test("discarding reviewed copies preserves a later edit from a disconnected tab", async () => {
  await testWrapper(async ({ reference, otherTab, docId }) => {
    await reference.loadDoc();
    await otherTab.loadDoc();
    otherTab.disconnect();
    otherTab.client["_bcHelper"]?.close();
    reference.disconnect();
    commitEdits(reference, ["first"]);
    await reference.assertIDBDoc({ doc: [], ops: ["first"] });
    await commands.deleteServerDoc(docId);
    reference.connect();
    await expectDeletion(reference, docId);
    const reviewed = await reference.client.getDeletion({ docId });
    if (reviewed?.status !== "deleted") throw new Error("Expected deletion");
    expect(reviewed.copies).toHaveLength(1);
    commitEdits(otherTab, ["later"]);
    await otherTab.client["_flushLocalOperations"](docId);
    await reviewed.discard();
    const remaining = await reference.client.getDeletion({ docId });
    expect(remaining?.copies).toHaveLength(1);
    expect(JSON.stringify(remaining?.copies)).toContain("later");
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
        const result = await reference.client.getDeletion({ docId });
        expect(JSON.stringify(result?.copies)).toContain("late");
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
    expect(await first.client.getDeletion(intent)).toMatchObject({
      status: "pending",
    });
    expect(await reference.client.getDeletion(intent)).toBeUndefined();
    expect(first.reqSpy).not.toHaveBeenCalled();
    const reload = await addNewDevice(userId);
    await expectDeletion(reload, docId);
    expect(
      reload.reqSpy.mock.calls.filter(([event]) => event === "delete-doc"),
    ).toHaveLength(1);
    expect(await reload.client.deleteDoc(intent)).toBe("deleted");
    expect(await reload.client.getDeletion(intent)).toMatchObject({
      status: "deleted",
    });
  });
});

test("losing the ACK while closed retries the same request on reconnect", async () => {
  await testWrapper(async ({ docId, addNewDevice }) => {
    const owner = await addNewDevice("owner-" + docId);
    const ackLost = owner.loseNextDeletionAck();
    await owner.client.deleteDoc({ docId });
    await ackLost;
    expect(await owner.client.getDeletion({ docId })).toMatchObject({
      status: "pending",
    });
    owner.connect();
    await expectDeletion(owner, docId);
    const requests = owner.reqSpy.mock.calls
      .filter(([event]) => event === "delete-doc")
      .map(([, payload]) => payload);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toStrictEqual(requests[0]);
  });
});

test("missing permission or a stale condition can veto a queued deletion", async () => {
  await testWrapper(async ({ docId, reference, addNewDevice }) => {
    const owner = await addNewDevice("owner-" + docId);
    await owner.loadDoc();
    commitEdits(owner, ["preserved"]);
    await owner.assertIDBDoc({ doc: ["preserved"], ops: [] });
    for (const device of [reference, owner]) {
      device.disconnect();
      await device.client.deleteDoc({ docId, condition: "expired" });
      device.connect();
      await expectDeletion(device, docId, "denied");
    }
    await reference.loadDoc({ createIfMissing: false });
    await reference.assertMemoryDoc(["preserved"]);
    const statuses: string[] = [];
    owner.client.on("deletion", (event) => statuses.push(event.status));
    await owner.client.deleteDoc({ docId, condition: "current" });
    await expectDeletion(owner, docId);
    await expectDeletion(reference, docId);
    expect(statuses).toStrictEqual(["pending", "deleted"]);
  });
});

test("a provider failure keeps the intent and unsent edits until confirmed on reconnect", async () => {
  await testWrapper(async ({ docId, addNewDevice }) => {
    const owner = await addNewDevice("owner-" + docId);
    owner.disconnect();
    await owner.loadDoc();
    commitEdits(owner, ["unpublished"]);
    const failures: Error[] = [];
    owner.client.on("deletion", (event) => {
      if (event.status === "error") failures.push(event.error);
    });
    await owner.client.deleteDoc({ docId, condition: "fail-once" });
    await owner.assertIDBDoc({ doc: [], ops: ["unpublished"] });
    owner.connect();
    await expect
      .poll(() => failures)
      .toMatchObject([{ type: "DatabaseError" }]);
    expect(await owner.client.getDeletion({ docId })).toMatchObject({
      status: "pending",
    });
    await owner.assertIDBDoc({ doc: [], ops: ["unpublished"] });
    expect(
      owner.reqSpy.mock.calls.filter(([event]) => event === "sync"),
    ).toHaveLength(0);
    owner.disconnect();
    owner.connect();
    await expectDeletion(owner, docId);
    const result = await owner.client.getDeletion({ docId });
    expect(JSON.stringify(result?.copies)).toContain("unpublished");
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
    await expectDeletion(second, docId);
    const sent = [
      ...first.reqSpy.mock.calls,
      ...second.reqSpy.mock.calls,
    ].filter(([event]) => event === "delete-doc");
    expect(sent).toHaveLength(1);
  });
});
