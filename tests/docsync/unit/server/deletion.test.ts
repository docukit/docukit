import { expect, test } from "vitest";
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
        expect(await ctx.deleteDoc?.({ ...removal, source: "server" })).toBe(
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
    expect(await T.sync({ docId, clock: 1 })).toMatchObject({
      data: { needsSerializedDoc: true },
    });
  });
});
