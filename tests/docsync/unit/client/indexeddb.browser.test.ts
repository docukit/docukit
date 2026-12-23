import { expect, test } from "vitest";
import { indexedDBProvider } from "@docukit/docsync/client";
import { openTestDatabase, transactionDone } from "./indexeddb/utils.js";

test("lists stored clocks, including ties and zero, and filters document IDs", async () => {
  const local = indexedDBProvider({ userId: crypto.randomUUID() });
  expect(
    await local.transaction("readonly", (ctx) => ctx.listClocks!()),
  ).toStrictEqual([]);

  await local.transaction("readwrite", async (ctx) => {
    for (const [docId, clock] of [
      ["a", 7],
      ["b", 3],
      ["c", 3],
      ["d", 0],
    ] as const)
      await ctx.saveSerializedDoc({
        docId,
        clock,
        serializedDoc: { text: docId },
      });
  });
  expect(
    await local.transaction("readonly", (ctx) => ctx.listClocks!()),
  ).toStrictEqual([
    { docId: "d", clock: 0 },
    { docId: "b", clock: 3 },
    { docId: "c", clock: 3 },
    { docId: "a", clock: 7 },
  ]);
  expect(
    await local.transaction("readonly", (ctx) =>
      ctx.listClocks!({ docIds: ["a", "a", "missing"] }),
    ),
  ).toStrictEqual([{ docId: "a", clock: 7 }]);
  expect(
    await local.transaction("readonly", (ctx) =>
      ctx.listClocks!({ docIds: [] }),
    ),
  ).toStrictEqual([]);

  await local.transaction("readwrite", (ctx) =>
    ctx.saveSerializedDoc({
      docId: "a",
      clock: 9,
      serializedDoc: { text: "updated" },
    }),
  );
  expect(
    await local.transaction("readonly", (ctx) =>
      ctx.listClocks!({ docIds: ["a"] }),
    ),
  ).toStrictEqual([{ docId: "a", clock: 9 }]);
});

test("providers on the same schema share snapshots and acknowledge exact operation batches", async () => {
  const userId = crypto.randomUUID();
  const first = indexedDBProvider({ userId });
  await first.transaction("readwrite", async (ctx) => {
    await ctx.saveSerializedDoc({
      docId: "a",
      clock: 1,
      serializedDoc: { text: "saved" },
    });
    await ctx.saveOperations({ docId: "a", operations: [{ insert: "first" }] });
    await ctx.saveOperations({
      docId: "a",
      operations: [{ insert: "second" }],
    });
  });
  const second = indexedDBProvider({ userId });
  expect(
    await second.transaction("readonly", (ctx) =>
      ctx.getSerializedDoc({ docId: "a" }),
    ),
  ).toStrictEqual({ docId: "a", clock: 1, serializedDoc: { text: "saved" } });
  const batches = await second.transaction("readonly", (ctx) =>
    ctx.getOperations({ docId: "a" }),
  );
  expect(batches.map(({ operations }) => operations)).toStrictEqual([
    [{ insert: "first" }],
    [{ insert: "second" }],
  ]);
  await second.transaction("readwrite", (ctx) =>
    ctx.deleteOperations({ docId: "a", ids: [batches[0]!.id] }),
  );
  expect(
    await first.transaction("readonly", (ctx) =>
      ctx.getOperations({ docId: "a" }),
    ),
  ).toStrictEqual([batches[1]]);
});

test("keeps users with schema-like suffixes isolated", async () => {
  const userId = crypto.randomUUID();
  const first = indexedDBProvider({ userId });
  await first.transaction("readwrite", async (ctx) => {
    await ctx.saveSerializedDoc({
      docId: "a",
      clock: 1,
      serializedDoc: { text: "private" },
    });
    await ctx.saveOperations({
      docId: "a",
      operations: [{ insert: "private" }],
    });
  });
  const second = indexedDBProvider({ userId: `${userId}-2` });
  await second.transaction("readonly", async (ctx) => {
    expect(await ctx.listClocks!()).toStrictEqual([]);
    expect(await ctx.getSerializedDoc({ docId: "a" })).toBeUndefined();
    expect(await ctx.getOperations({ docId: "a" })).toStrictEqual([]);
  });
});

test("starts empty while a previous database with unsent work remains open", async () => {
  const userId = crypto.randomUUID();
  const previous = await openTestDatabase(userId);
  const write = previous.transaction(["docs", "operations"], "readwrite");
  write
    .objectStore("docs")
    .put({ docId: "a", clock: 0, serializedDoc: { text: "local only" } });
  write
    .objectStore("operations")
    .add({ docId: "a", operations: [{ insert: "unsent" }] });
  await transactionDone(write);

  const local = indexedDBProvider({ userId });
  await local.transaction("readonly", async (ctx) => {
    expect(await ctx.listClocks!()).toStrictEqual([]);
    expect(await ctx.getSerializedDoc({ docId: "a" })).toBeUndefined();
    expect(await ctx.getOperations({ docId: "a" })).toStrictEqual([]);
  });
  await local.transaction("readwrite", (ctx) =>
    ctx.saveSerializedDoc({
      docId: "a",
      clock: 5,
      serializedDoc: { text: "current" },
    }),
  );

  const read = previous.transaction(["docs", "operations"]);
  const snapshot = read.objectStore("docs").get("a");
  const pending = read.objectStore("operations").count();
  await transactionDone(read);
  expect(snapshot.result).toStrictEqual({
    docId: "a",
    clock: 0,
    serializedDoc: { text: "local only" },
  });
  expect(pending.result).toBe(1);
});

test("upgrades protocol v4 data in place, retaining pending batch IDs and clocks", async () => {
  const userId = crypto.randomUUID();
  const db = await openTestDatabase(userId, `docsync:v4:${userId}`);
  const tx = db.transaction(["docs", "operations"], "readwrite");
  const stored = { docId: "note", clock: 3, serializedDoc: { text: "saved" } };
  tx.objectStore("docs").put(stored);
  const operations = [{ insert: "offline" }];
  const key = tx.objectStore("operations").add({ docId: "note", operations });
  await transactionDone(tx);
  db.close();
  const provider = indexedDBProvider({ userId });
  await provider.transaction("readonly", async (ctx) => {
    expect(await ctx.deletion?.get("note")).toBeUndefined();
    expect(await ctx.getSerializedDoc(stored)).toStrictEqual(stored);
    expect(await ctx.getOperations(stored)).toStrictEqual([
      { id: key.result, operations },
    ]);
  });
});

test("confirmed deletion leaves only the ID and status in docs", async () => {
  const userId = crypto.randomUUID();
  const provider = indexedDBProvider({ userId });
  const docId = "note";
  await provider.transaction("readwrite", async (ctx) => {
    await ctx.saveSerializedDoc({
      docId,
      clock: 1,
      serializedDoc: { text: "saved" },
    });
    await ctx.saveOperations({ docId, operations: [{ insert: "offline" }] });
    await ctx.deletion!.save({ docId, status: "pending", requestId: "r1" });
    expect(await ctx.deletion!.listPending()).toStrictEqual([docId]);
    await ctx.deletion!.save({ docId, status: "deleted" });
    expect(await ctx.deletion!.listPending()).toStrictEqual([]);
    expect(await ctx.listClocks!()).toStrictEqual([]);
  });
  const db = await openTestDatabase(userId, `docsync:v4:${userId}`);
  expect([...db.objectStoreNames]).toStrictEqual(["docs", "operations"]);
  const read = db.transaction(["docs", "operations"]);
  const rows = read.objectStore("docs").getAll();
  const operations = read.objectStore("operations").count();
  await transactionDone(read);
  expect(rows.result).toStrictEqual([{ docId, status: "deleted" }]);
  expect(operations.result).toBe(0);
});

test("a failed local purge rolls back the marker and restores the snapshot and unsent edits", async () => {
  const provider = indexedDBProvider({ userId: crypto.randomUUID() });
  const docId = "note";
  const stored = { docId, clock: 1, serializedDoc: { text: "base" } };
  await provider.transaction("readwrite", async (ctx) => {
    await ctx.saveSerializedDoc(stored);
    await ctx.saveOperations({ docId, operations: [{ text: "draft" }] });
  });
  await expect(
    provider.transaction("readwrite", async (ctx) => {
      await ctx.deletion?.save({ docId, status: "deleted" });
      expect(await ctx.getSerializedDoc({ docId })).toBeUndefined();
      expect(await ctx.getOperations({ docId })).toStrictEqual([]);
      throw new Error("abort");
    }),
  ).rejects.toThrow("abort");
  await provider.transaction("readonly", async (ctx) => {
    expect(await ctx.getSerializedDoc({ docId })).toStrictEqual(stored);
    expect(await ctx.getOperations({ docId })).toHaveLength(1);
    expect(await ctx.deletion?.get(docId)).toBeUndefined();
  });
});
