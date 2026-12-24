import { expect, test, vi } from "vitest";
import {
  createHoldableProvider,
  createTestOperation,
  testWrapper,
} from "./utils.js";

const auth = { mode: "token" as const, getToken: () => "valid-owner" };
const docId = "01kfpgjsabrpdcw0qgh5evhy2n";
const removal = { docId, userId: "owner" };
const deleted = { data: { docId, deleted: true } };

test("denial preserves the snapshot and log, deletion is terminal even on an authorized socket", async () => {
  const afterDeleteOperations = vi.fn();
  const { provider } = createHoldableProvider(afterDeleteOperations);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const serializedDoc = await T.seedDocument(docId, 1);
    const before = await T.storedState(docId);
    expect(await T.server.deleteDoc({ ...removal, userId: "other" })).toBe(
      "denied",
    );
    expect(await T.storedState(docId)).toStrictEqual(before);
    expect(afterDeleteOperations).not.toHaveBeenCalled();
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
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

test("a failed log deletion rolls back the snapshot and keeps subscribers connected", async () => {
  const afterDeleteOperations = vi.fn();
  const { provider } = createHoldableProvider(afterDeleteOperations);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    await T.seedDocument(docId, 2);
    const before = await T.storedState(docId);
    const unsubscribed = vi.fn();
    T.server.onDocUnsubscribe(unsubscribed);
    afterDeleteOperations.mockImplementationOnce(() => {
      throw new Error("Could not clear edits");
    });

    await expect(T.server.deleteDoc(removal)).rejects.toThrow(
      "Could not clear edits",
    );
    expect(await T.storedState(docId)).toStrictEqual(before);
    expect(unsubscribed).not.toHaveBeenCalled();
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
    expect(unsubscribed).toHaveBeenCalledOnce();
  });
});

test("a late sync cannot publish presence while waiting to read the tombstone", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    await T.server.deleteDoc(removal);
    const subscribed = vi.fn();
    T.server.onDocSubscribe(subscribed);
    const { sync, presence } = await provider.transaction(
      { docId, mode: "readwrite" },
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
      expect(await T.server.deleteDoc(removal)).toBe("deleted");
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
      T.server.onSyncRequest(() => resolve(T.server.deleteDoc(removal)));
    });
    await T.sync({ docId, serializedDoc });
    expect(await deletion).toBe("deleted");
    // Wait behind the queued compaction before inspecting the stored state.
    await provider.transaction({ docId, mode: "readwrite" }, async (ctx) => {
      expect(await ctx.getSerializedDoc({ docId })).toStrictEqual({
        deleted: true,
      });
      expect(await ctx.getOperations({ docId, clock: 0 })).toStrictEqual([]);
    });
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
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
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
    await provider.transaction({ docId, mode: "readwrite" }, async (ctx) => {
      await ctx.deleteOperations({ docId, count: 1 });
    });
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
      provider.transaction({ docId, mode: "readwrite" }, async (ctx) => {
        expect(await ctx.deleteSerializedDoc(removal)).toBe(true);
        expect(await ctx.getSerializedDoc({ docId })).toStrictEqual({
          deleted: true,
        });
        expect(await ctx.getOperations({ docId, clock: 0 })).toStrictEqual(
          before.batches,
        );
        await ctx.deleteOperations({ docId, count: "all" });
        expect(await ctx.getOperations({ docId, clock: 0 })).toStrictEqual([]);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await T.storedState(docId)).toStrictEqual(before);
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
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
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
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
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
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
