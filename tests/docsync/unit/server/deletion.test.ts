import { expect, expectTypeOf, test, vi } from "vitest";
import {
  createHoldableProvider,
  createTestOperation,
  testWrapper,
} from "./utils.js";

const auth = { mode: "token" as const, getToken: () => "valid-owner" };
const docId = "01kfpgjsabrpdcw0qgh5evhy2n";
const other = "01kfpgjsabrpdcw0qgh5evhy2p";
const removal = { docIds: [docId], userId: "owner" };
const success = { deleted: [docId], denied: [] };
const deleted = { data: { docId, deleted: true } };

test("denial preserves the snapshot and log, deletion is terminal even on an authorized socket", async () => {
  const afterDeleteOperations = vi.fn();
  const { provider } = createHoldableProvider(afterDeleteOperations);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const serializedDoc = await T.seedDocument(docId, 1);
    const before = await T.storedState(docId);
    expect(
      await T.server.deleteDocs({ ...removal, userId: "other" }),
    ).toStrictEqual({ deleted: [], denied: [docId] });
    expect(await T.storedState(docId)).toStrictEqual(before);
    expect(afterDeleteOperations).not.toHaveBeenCalled();
    expect(await T.server.deleteDocs(removal)).toStrictEqual(success);
    expect(await T.server.deleteDocs(removal)).toStrictEqual(success);
    expect(afterDeleteOperations).toHaveBeenCalledWith("all");
    for (const request of [
      { clock: 1 },
      { serializedDoc },
      { clock: 1, serializedDoc, operations: [createTestOperation()] },
    ]) {
      expect(await T.sync({ docId, ...request })).toStrictEqual(deleted);
    }
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { deleted: true },
      batches: [],
    });
  });
});

test("a provider can deny the entire batch without editing or unsubscribing any document", async () => {
  const { provider } = createHoldableProvider();
  const transact = provider.transaction.bind(provider);
  provider.transaction = (request, callback) =>
    transact(request, (ctx) =>
      callback({
        ...ctx,
        prepareDeletion: () => Promise.resolve({ allowed: [] }),
      }),
    );
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const ids = [docId, other];
    for (const id of ids) await T.seedDocument(id, 1);
    const before = await Promise.all(ids.map(T.storedState));
    const unsubscribed = vi.fn();
    T.server.onDocUnsubscribe(unsubscribed);

    const result = await T.server.deleteDocs({
      userId: "owner",
      docIds: [docId, other, docId],
    });
    expect(result).toStrictEqual({ deleted: [], denied: ids });
    expect(await Promise.all(ids.map(T.storedState))).toStrictEqual(before);
    expect(unsubscribed).not.toHaveBeenCalled();
  });
});

test("a failed log deletion rolls back the whole batch and keeps subscribers connected", async () => {
  const afterDeleteOperations = vi.fn();
  const { provider } = createHoldableProvider(afterDeleteOperations);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const batch = { userId: "owner", docIds: [docId, other] };
    for (const id of batch.docIds) await T.seedDocument(id, 2);
    const readBatch = () => Promise.all(batch.docIds.map(T.storedState));
    const before = await readBatch();
    const unsubscribed = vi.fn();
    T.server.onDocUnsubscribe(unsubscribed);
    afterDeleteOperations.mockImplementationOnce(() => {
      throw new Error("Could not clear edits");
    });

    await expect(T.server.deleteDocs(batch)).rejects.toThrow(
      "Could not clear edits",
    );
    expect(await readBatch()).toStrictEqual(before);
    expect(unsubscribed).not.toHaveBeenCalled();
    expect(await T.server.deleteDocs(batch)).toStrictEqual({
      deleted: batch.docIds,
      denied: [],
    });
    expect(unsubscribed).toHaveBeenCalledTimes(2);
  });
});

test("a late sync cannot publish presence while waiting to read the tombstone", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    await T.server.deleteDocs(removal);
    const subscribed = vi.fn();
    T.server.onDocSubscribe(subscribed);
    const { sync, presence } = await provider.transaction(
      { docIds: [docId], mode: "readwrite" },
      async () => {
        const sync = T.sync({ docId });
        const presence = await T.socket.emitWithAck("presence", {
          docId,
          presence: { cursor: 1 },
        });
        return { sync, presence };
      },
    );
    expect(await sync).toStrictEqual(deleted);
    expect(presence).toMatchObject({ error: { type: "AuthorizationError" } });
    expect(subscribed).not.toHaveBeenCalled();
  });
});

test("throwing subscription observers cannot change committed results or hide them from others", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const subscribed = vi.fn();
    const observer = vi.fn();
    const report = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    T.server.onDocSubscribe(() => {
      throw new Error("subscriber failed");
    });
    T.server.onDocSubscribe(subscribed);
    T.server.onDocUnsubscribe(() => {
      throw new Error("observer failed");
    });
    T.server.onDocUnsubscribe(observer);
    try {
      await T.syncOperations(docId, 1);
      expect(subscribed).toHaveBeenCalledOnce();
      expect((await T.storedState(docId)).batches).toHaveLength(1);
      expect(await T.server.deleteDocs(removal)).toStrictEqual(success);
      expect(observer).toHaveBeenCalledWith(
        expect.objectContaining({ docId, reason: "doc-deleted" }),
      );
      expect(report).toHaveBeenCalledTimes(2);
    } finally {
      report.mockRestore();
    }
  });
});

test("compaction skips a document deleted after sync read its operations", async () => {
  const afterDeleteOperations = vi.fn();
  const { provider } = createHoldableProvider(afterDeleteOperations);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const serializedDoc = await T.seedDocument(docId, 100);
    // The server emits the sync result before queuing compaction.
    const deletion = new Promise((resolve) => {
      T.server.onSyncRequest(() => resolve(T.server.deleteDocs(removal)));
    });
    await T.sync({ docId, serializedDoc });
    expect(await deletion).toStrictEqual(success);
    // Wait behind the queued compaction before inspecting the stored state.
    await provider.transaction(
      { docIds: [docId], mode: "readwrite" },
      async (ctx) => {
        expect(await ctx.getSerializedDoc({ docId })).toStrictEqual({
          deleted: true,
        });
        expect(await ctx.getOperations({ docId, clock: 0 })).toStrictEqual([]);
      },
    );
    expect(afterDeleteOperations.mock.calls).toStrictEqual([["all"]]);
  });
});

test("deletion serializes with compaction", async () => {
  const { provider, hold } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const serializedDoc = await T.seedDocument(docId, 100);
    hold({ transaction: 2, until: 3 });
    await T.sync({ docId, serializedDoc });
    expect(await T.server.deleteDocs(removal)).toStrictEqual(success);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { deleted: true },
      batches: [],
    });
  });
});

test("a numeric count removes whole batches, even when a batch contains multiple edits", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const first = [createTestOperation(), createTestOperation()];
    const last = [createTestOperation()];
    await T.sync({ docId, operations: first });
    await T.sync({ docId, operations: last, clock: 1 });
    await provider.transaction(
      { docIds: [docId], mode: "readwrite" },
      async (ctx) => {
        await ctx.deleteOperations({ docId, count: 1 });
      },
    );
    expect((await T.storedState(docId)).batches).toStrictEqual([last]);
  });
});

test("aborting deletion restores a log even when there was no snapshot", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    await T.syncOperations(docId, 1);
    const before = await T.storedState(docId);
    expect(before.snapshot).toBeUndefined();
    expect(before.batches).toHaveLength(1);
    await expect(
      provider.transaction(
        { docIds: [docId], mode: "readwrite" },
        async (ctx) => {
          await ctx.deleteSerializedDoc({ docId });
          await ctx.deleteOperations({ docId, count: "all" });
          throw new Error("abort");
        },
      ),
    ).rejects.toThrow("abort");
    expect(await T.storedState(docId)).toStrictEqual(before);
    expect(await T.server.deleteDocs(removal)).toStrictEqual(success);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { deleted: true },
      batches: [],
    });
  });
});

test("a restarted server still reports deletion on replay against the same provider", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    expect(await T.server.deleteDocs(removal)).toStrictEqual(success);
  });
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    expect(
      await T.sync({ docId, clock: 0, operations: [createTestOperation()] }),
    ).toStrictEqual(deleted);
  });
});

test("the in-memory provider allows deletion before the first upload without configuration", async () => {
  await testWrapper({ auth }, async (T) => {
    await T.waitForConnect();
    expect(await T.server.deleteDocs(removal)).toStrictEqual(success);
    const events: unknown[] = [];
    T.server.onSyncRequest(({ status, res, error }) => {
      events.push({ status, res, error });
    });
    expect(await T.sync({ docId, clock: 1 })).toStrictEqual(deleted);
    expect(events).toStrictEqual([
      { status: "success", res: deleted.data, error: undefined },
    ]);
  });
});

test("one transaction deletes only allowed IDs and refreshes related documents after commit", async () => {
  const denied = "01kfpgjsabrpdcw0qgh5evhy2q";
  const related = "01kfpgjsabrpdcw0qgh5evhy2r";
  const clear = vi.fn();
  const { provider } = createHoldableProvider(clear);
  const transact = provider.transaction.bind(provider);
  const requests: (readonly string[])[] = [];
  provider.transaction = (request, callback) =>
    transact(request, (ctx) =>
      callback({
        ...ctx,
        prepareDeletion: ({ docIds }) => {
          requests.push(request.docIds);
          return Promise.resolve({
            allowed: docIds.filter((id) => id !== denied),
            changed: [related, related],
          });
        },
      }),
    );

  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    for (const id of [docId, other, denied, related])
      await T.seedDocument(id, 1);
    const before = await T.storedState(denied);
    const notifications: string[] = [];
    T.socket.on("doc-deleted", (ev) => notifications.push(ev.docId));
    const dirty = vi.fn();
    T.socket.on("dirty", dirty);
    const result = await T.server.deleteDocs({
      userId: "owner",
      docIds: [docId, denied, other, docId],
    });
    expectTypeOf(result).toEqualTypeOf<{
      deleted: string[];
      denied: string[];
    }>();
    expect(result).toStrictEqual({ deleted: [docId, other], denied: [denied] });
    expect(requests).toStrictEqual([[docId, denied, other]]);
    expect(clear.mock.calls).toStrictEqual([["all"], ["all"]]);
    for (const id of result.deleted) {
      expect(await T.storedState(id)).toStrictEqual({
        snapshot: { deleted: true },
        batches: [],
      });
      expect(await T.sync({ docId: id })).toStrictEqual({
        data: { docId: id, deleted: true },
      });
    }
    expect(await T.storedState(denied)).toStrictEqual(before);
    expect(notifications).toStrictEqual([docId, other]);
    expect(dirty).toHaveBeenCalledExactlyOnceWith({ docId: related });
  });
});

test("a missing marker aborts the batch before clearing edits or notifying subscribers", async () => {
  const clear = vi.fn();
  const { provider } = createHoldableProvider(clear);
  const transact = provider.transaction.bind(provider);
  provider.transaction = (request, callback) =>
    transact(request, (ctx) =>
      callback({ ...ctx, deleteSerializedDoc: () => Promise.resolve() }),
    );
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    await T.seedDocument(docId, 1);
    const before = await T.storedState(docId);
    const unsubscribe = vi.fn();
    T.server.onDocUnsubscribe(unsubscribe);
    await expect(T.server.deleteDocs(removal)).rejects.toThrow(
      "Deletion was not recorded",
    );
    expect(await T.storedState(docId)).toStrictEqual(before);
    expect(clear).not.toHaveBeenCalled();
    expect(unsubscribe).not.toHaveBeenCalled();
  });
});

test("overlapping batches in opposite order serialize and both retries succeed", async () => {
  await testWrapper({ auth }, async (T) => {
    await T.waitForConnect();
    await T.seedDocument(docId, 1);
    await T.seedDocument(other, 1);
    const unsubscribe = vi.fn();
    T.server.onDocUnsubscribe(unsubscribe);
    const orders = [
      [docId, other],
      [other, docId],
    ];
    const results = await Promise.all(
      orders.map((docIds) => T.server.deleteDocs({ userId: "owner", docIds })),
    );
    expect(results).toStrictEqual(
      orders.map((deleted) => ({ deleted, denied: [] })),
    );
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});

test("a subscribed device cannot edit a document that another server process deleted", async () => {
  const { provider } = createHoldableProvider();
  const transact = provider.transaction.bind(provider);
  // A provider can keep the clock of a deleted document.
  provider.transaction = (request, callback) =>
    transact(request, (ctx) =>
      callback({
        ...ctx,
        saveOperations: (args) =>
          args.operations.length > 0
            ? ctx.saveOperations(args)
            : Promise.resolve(1),
      }),
    );
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    await T.seedDocument(docId, 1);
    // The processes share the database, not the subscriptions.
    await provider.transaction(
      { docIds: [docId], mode: "readwrite" },
      async (ctx) => {
        await ctx.deleteSerializedDoc({ docId });
        await ctx.deleteOperations({ docId, count: "all" });
      },
    );
    expect(await T.push(docId, [createTestOperation()])).toStrictEqual(deleted);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { deleted: true },
      batches: [],
    });
  });
});

test("a subscribed device that lacks a batch saved outside a sync has to subscribe again", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    await T.seedDocument(docId, 1);
    const outside = [createTestOperation()];
    const own = [createTestOperation()];
    await provider.transaction({ docIds: [docId], mode: "readwrite" }, (ctx) =>
      ctx.saveOperations({ docId, operations: outside }),
    );
    // Saving it here would give it a clock that this device cannot count to.
    expect(await T.push(docId, own)).toMatchObject({
      data: { needsSerializedDoc: true },
    });
    expect((await T.storedState(docId)).batches).toHaveLength(2);
    expect(await T.sync({ docId, clock: 1, operations: own })).toMatchObject({
      data: { clock: 3, operations: outside },
    });
    expect(await T.push(docId, own)).toStrictEqual({ data: { clock: 4 } });
  });
});
