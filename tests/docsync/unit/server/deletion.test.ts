import { expect, test, vi } from "vitest";
import {
  createHoldableProvider,
  createTestOperation,
  testWrapper,
} from "./utils.js";

const auth = { mode: "token" as const, getToken: () => "valid-owner" };
const docId = "01kfpgjsabrpdcw0qgh5evhy2n";
const removal = { docId, userId: "owner" };

test("denial preserves the snapshot and log, deletion is terminal even on an authorized socket", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const serializedDoc = await T.seedDocument(docId, 1);
    expect(await T.server.deleteDoc({ ...removal, userId: "other" })).toBe(
      "denied",
    );
    expect((await T.storedState(docId)).batches).toHaveLength(1);
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
    for (const request of [
      { clock: 1 },
      { serializedDoc },
      { clock: 1, serializedDoc, operations: [createTestOperation()] },
    ]) {
      expect(await T.sync({ docId, ...request })).toMatchObject({
        error: { type: "DocDeleted" },
      });
    }
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { deleted: true },
      batches: [],
    });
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
    expect(await sync).toMatchObject({ error: { type: "DocDeleted" } });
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

test("direct writes cannot replace a committed tombstone", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const serializedDoc = await T.seedDocument(docId, 0);
    await T.server.deleteDoc(removal);
    await provider.transaction({ docId, mode: "readwrite" }, async (ctx) => {
      await expect(
        ctx.saveSerializedDoc({ docId, serializedDoc, clock: 1 }),
      ).rejects.toThrow("Document deleted");
      await expect(
        ctx.saveOperations({ docId, operations: [createTestOperation()] }),
      ).rejects.toThrow("Document deleted");
    });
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
        expect(await ctx.deleteDoc({ ...removal, source: "server" })).toBe(
          true,
        );
        expect(await ctx.getSerializedDoc({ docId })).toStrictEqual({
          deleted: true,
        });
        expect(await ctx.getOperations({ docId, clock: 0 })).toStrictEqual([]);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await T.storedState(docId)).toStrictEqual(before);
  });
});

test("a restarted server still rejects a replay against the same provider", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    expect(await T.server.deleteDoc(removal)).toBe("deleted");
  });
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    expect(
      await T.sync({ docId, clock: 0, operations: [createTestOperation()] }),
    ).toMatchObject({ error: { type: "DocDeleted" } });
  });
});

test("no configured policy means no deletion, including for an unseen ID", async () => {
  await testWrapper({ auth }, async (T) => {
    await T.waitForConnect();
    expect(await T.server.deleteDoc(removal)).toBe("denied");
    const result = await new Promise<unknown>((resolve) =>
      T.socket.emit("delete-doc", { docId, requestId: "attempt" }, resolve),
    );
    expect(result).toStrictEqual({ status: "denied" });
    expect(await T.sync({ docId, clock: 1 })).toMatchObject({
      data: { needsSerializedDoc: true },
    });
  });
});
