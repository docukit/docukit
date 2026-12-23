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
      snapshot: undefined,
      batches: [],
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
      snapshot: undefined,
      batches: [],
    });
  });
});

test("a failed commit leaves no deletion marker", async () => {
  const { provider } = createHoldableProvider();
  await expect(
    provider.transaction({ docId, mode: "readwrite" }, async (ctx) => {
      expect(
        await ctx.deletion?.deleteDoc({ source: "server", userId: "owner" }),
      ).toBe(true);
      throw new Error("abort");
    }),
  ).rejects.toThrow("abort");
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    expect(await T.sync({ docId, clock: 1 })).toMatchObject({
      data: { needsSerializedDoc: true },
    });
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
