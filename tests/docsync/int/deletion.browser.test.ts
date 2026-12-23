import { expect, test, vi } from "vitest";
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
      expect(await client.getDeletion({ docId })).toStrictEqual({
        status: "deleted",
      });
    }
    otherTab.connect();
    await expect.poll(() => otherTab.client["_socket"].connected).toBe(true);
    expect(
      otherTab.client.getDocObserver({ id: docId, type: "test" }).getSnapshot(),
    ).toMatchObject(deleted);
  });
});

test("a deleted ID discards a late first upload and stays deleted offline after restart", async () => {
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
    await reload.assertIDBDoc();
    expect(await reload.client.getDeletion({ docId })).toStrictEqual({
      status: "deleted",
    });
    expect(await otherDevice.client.getDeletion({ docId })).toBeUndefined();
  });
});

test.each(["reconnect", "reopen"])(
  "a failed local purge closes the document immediately and retries on %s",
  async (retry) => {
    await testWrapper(async ({ reference, docId }) => {
      const { client } = reference;
      await reference.loadDoc();
      await expect.poll(() => client["_syncQueue"].size).toBe(0);
      const { provider } = await client["_localPromise"];
      const events: string[] = [];
      client.on("deletion", (event) => events.push(event.status));
      const dispose = vi.spyOn(client["_docBinding"], "dispose");
      const write = vi
        .spyOn(provider, "transaction")
        .mockRejectedValueOnce(new Error("disk full"));
      try {
        await commands.deleteServerDoc(docId);
        await expect.poll(() => events).toStrictEqual(["error"]);
        const query = client.getDocObserver({
          id: docId,
          type: "test",
          createIfMissing: true,
        });
        expect(query.getSnapshot()).toMatchObject(deleted);
        expect(query.getSnapshot().data).toBeUndefined();
        expect(dispose).toHaveBeenCalledWith(reference.doc);
        await reference.assertIDBDoc({ doc: [], ops: [] });
        reference.disconnect();
        if (retry === "reconnect") reference.connect();
        else {
          reference.unLoadDoc();
          await expect.poll(() => client["_docsCache"].has(docId)).toBe(false);
          await expect(reference.loadDoc()).rejects.toMatchObject({
            type: "DocDeleted",
          });
        }
        await expect.poll(() => events).toStrictEqual(["error", "deleted"]);
        await reference.assertIDBDoc();
        expect(query.getSnapshot()).toMatchObject(deleted);
      } finally {
        dispose.mockRestore();
        write.mockRestore();
      }
    });
  },
);

test.each(["getDeletion", "deleteDoc"] as const)(
  "a disconnected tab invalidates a missed deletion when calling %s",
  async (method) => {
    await testWrapper(async ({ reference, otherTab, docId }) => {
      await reference.loadDoc();
      await otherTab.loadDoc();
      otherTab.disconnect();
      otherTab.client["_bcHelper"]?.close();
      await commands.deleteServerDoc(docId);
      await expectDeletion(reference, docId);
      const { client } = otherTab;
      const query = client.getDocObserver({ id: docId, type: "test" });
      expect(query.getSnapshot().data).toBeDefined();
      await client[method]({ docId });
      expect(query.getSnapshot()).toMatchObject(deleted);
      expect(query.getSnapshot().data).toBeUndefined();
    });
  },
);

test("a tab that missed the deletion cannot persist a late edit", async () => {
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
    commitEdits(otherTab, ["later"]);
    await otherTab.client["_flushLocalOperations"](docId);
    expect(
      otherTab.client.getDocObserver({ id: docId, type: "test" }).getSnapshot(),
    ).toMatchObject(deleted);
    await otherTab.assertIDBDoc();
  });
});

test.each(["request", "response"] as const)(
  "a delayed sync %s cannot recreate a deleted document or restore edits",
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
        await reference.assertIDBDoc();
      } finally {
        held.restore();
      }
    });
  },
);

test("a sync response discovers a marker persisted by another tab without a broadcast", async () => {
  await testWrapper(async ({ reference, otherTab, docId }) => {
    await reference.loadDoc();
    await expect.poll(() => reference.client["_syncQueue"].size).toBe(0);
    const events: string[] = [];
    reference.client.on("deletion", (event) => events.push(event.status));
    const held = reference.holdNextSyncRequest("response");
    try {
      commitEdits(reference, ["late"]);
      await held.captured;
      const { provider } = await otherTab.client["_localPromise"];
      await provider.transaction("readwrite", async (ctx) =>
        ctx.deletion?.save({ docId, status: "deleted" }),
      );
      held.release();
      await reference.client["_syncQueue"].get(docId)?.settled;
      expect(events).toStrictEqual(["deleted"]);
      expect(
        reference.client
          .getDocObserver({ id: docId, type: "test" })
          .getSnapshot(),
      ).toMatchObject(deleted);
      await reference.assertIDBDoc();
    } finally {
      held.restore();
    }
  });
});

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

test.each(["failed", "denied"])(
  "a late %s ACK cannot override a subscribed client's confirmed deletion",
  async (status) => {
    await testWrapper(async ({ docId, addNewDevice }) => {
      const owner = await addNewDevice("owner-" + docId);
      await owner.loadDoc();
      const { client } = owner;
      await expect.poll(() => client["_syncQueue"].size).toBe(0);
      const events: string[] = [];
      client.on("deletion", (event) => events.push(event.status));
      const captured = new Promise<() => void>((resolve) => {
        owner.reqSpy.mockImplementationOnce((event, _, ack) => {
          expect(event).toBe("delete-doc");
          resolve(() => ack?.({ status }));
        });
      });
      await client.deleteDoc({ docId });
      const respond = await captured;
      const request = client["_deleteRequests"].get(docId);
      const { provider } = await client["_localPromise"];
      const write = vi.spyOn(provider, "transaction");
      const purgeFails = status === "denied";
      if (purgeFails) write.mockRejectedValueOnce(new Error("disk full"));
      try {
        await commands.deleteServerDoc(docId);
        const expected = ["pending", purgeFails ? "error" : "deleted"];
        await expect.poll(() => events).toStrictEqual(expected);
        respond();
        await request;
        expect(events).toStrictEqual(expected);
        if (purgeFails) {
          expect(await client.getDeletion({ docId })).toMatchObject({
            status: "pending",
          });
          owner.disconnect();
          owner.connect();
          await expectDeletion(owner, docId);
          expect(events).toStrictEqual([...expected, "deleted"]);
        }
      } finally {
        write.mockRestore();
      }
    });
  },
);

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

test("a refused deletion before first upload preserves the offline edits", async () => {
  await testWrapper(async ({ docId, addNewDevice }) => {
    const device = await addNewDevice("owner-of-another-document");
    device.disconnect();
    await device.loadDoc();
    commitEdits(device, ["local"]);
    await device.client.deleteDoc({ docId });
    device.connect();
    await expectDeletion(device, docId, "denied");
    await device.assertIDBDoc({ doc: ["local"], ops: [] });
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
      if (device === owner) commitEdits(owner, ["offline"]);
      await device.client.deleteDoc({ docId, condition: "expired" });
      device.connect();
      await expectDeletion(device, docId, "denied");
    }
    await owner.assertIDBDoc({ doc: ["preserved", "offline"], ops: [] });
    await reference.loadDoc({ createIfMissing: false });
    await reference.assertMemoryDoc(["preserved", "offline"]);
    const statuses: string[] = [];
    owner.client.on("deletion", (event) => statuses.push(event.status));
    await owner.client.deleteDoc({ docId, condition: "current" });
    await expectDeletion(owner, docId);
    await expectDeletion(reference, docId);
    expect(statuses).toStrictEqual(["pending", "deleted"]);
  });
});

test.each(["manual", "reconnect"])(
  "a provider failure preserves the intent and unsent edits until a %s retry",
  async (retry) => {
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
      if (retry === "manual")
        await owner.client.deleteDoc({ docId, condition: "fail-once" });
      else {
        owner.disconnect();
        owner.connect();
      }
      await expectDeletion(owner, docId);
      const requests = owner.reqSpy.mock.calls.filter(
        ([event]) => event === "delete-doc",
      );
      expect(requests).toHaveLength(2);
      expect(requests[1]?.[1]).toStrictEqual(requests[0]?.[1]);
      await owner.assertIDBDoc();
    });
  },
);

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
