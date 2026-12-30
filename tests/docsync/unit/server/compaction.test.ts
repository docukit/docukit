import { expect, test, vi } from "vitest";
import { DocNodeBinding } from "@docukit/docsync/docnode";
import type { JsonDoc, Operations } from "@docukit/docnode";
import {
  createHoldableProvider,
  createTestOperation,
  testWrapper,
} from "./utils.js";
import { testDocConfig } from "../../int/utils.js";

const auth = { mode: "token" as const, getToken: () => "valid-writer" };
const docId = "01kfpgjsabrpdcw0qgh5evhy2g";
const write = { mode: "readwrite" as const, docIds: [docId] };
const batch = (length: number) => Array.from({ length }, createTestOperation);
const binding = DocNodeBinding([testDocConfig]);

function replay(snapshot: JsonDoc, operations: Operations[]) {
  const doc = binding.deserialize(snapshot, docId);
  for (const operation of operations) binding.applyOperations(doc, operation);
  const result = binding.serialize(doc);
  binding.dispose(doc);
  return result;
}

test("one subscribed writer compacts at 100 without fetching its own edits", async () => {
  const trim = vi.fn();
  const { provider, reads } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const edits = batch(100);
    for (const [i, edit] of edits.entries()) {
      expect(await T.push(docId, [edit])).toStrictEqual({
        data: { clock: i + 1 },
      });
      if (i === 98) {
        await T.push(docId, []);
        expect(trim).not.toHaveBeenCalled();
        // Subscription and the existing clock-zero check on the first push.
        expect(reads).toStrictEqual({ snapshot: 2, log: 1 });
      }
    }
    const serializedDoc = replay(original, edits);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { serializedDoc, clock: 100 },
      batches: [],
    });
    expect(trim.mock.calls).toStrictEqual([[100]]);

    const tail = batch(2);
    await T.push(docId, tail);
    for (const clock of [0, 99, 100]) {
      expect(await T.sync({ docId, clock })).toStrictEqual({
        data: {
          docId,
          clock: 101,
          serializedDoc: clock < 100 ? serializedDoc : null,
          operations: tail,
        },
      });
    }
    expect(trim).toHaveBeenCalledOnce();
  });
});

test("counts accepted operations across batches and cold subscriptions, never repeated reads", async () => {
  const trim = vi.fn();
  const { provider } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const a = batch(60);
    const b = batch(39);
    await T.push(docId, a);
    await T.push(docId, b);
    await T.socket.emitWithAck("unsubscribe-doc", { docId });
    for (const clock of [1, 1, 2]) {
      await T.sync({ docId, clock });
    }
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { clock: 0, serializedDoc: original },
      batches: [a, b],
    });
    const c = batch(1);
    await T.sync({ docId, clock: 2, operations: c });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: {
        clock: 3,
        serializedDoc: replay(original, [...a, ...b, ...c]),
      },
      batches: [],
    });
    expect(trim.mock.calls).toStrictEqual([[3]]);
  });
});

test("a returning writer reads only its missing suffix when the room knows the head", async () => {
  const { provider, reads } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const first = batch(60);
    const missing = batch(38);
    await T.push(docId, first);
    await T.push(docId, missing);
    const before = reads.log;
    const own = batch(1);
    expect(await T.sync({ docId, clock: 1, operations: own })).toStrictEqual({
      data: { docId, clock: 3, serializedDoc: null, operations: missing },
    });
    expect(reads.log - before).toBe(1);
    const last = batch(1);
    await T.push(docId, last);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: {
        clock: 4,
        serializedDoc: replay(original, [
          ...first,
          ...missing,
          ...own,
          ...last,
        ]),
      },
      batches: [],
    });
  });
});

test("one oversized batch rolls back a failed trim and retries on an empty push", async () => {
  const trim = vi.fn().mockImplementationOnce(() => {
    throw new Error("trim failed");
  });
  const { provider } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const edits = batch(105);
    expect(await T.push(docId, edits)).toStrictEqual({ data: { clock: 1 } });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { serializedDoc: original, clock: 0 },
      batches: [edits],
    });
    expect(trim).toHaveBeenCalledOnce();
    expect(await T.push(docId, [])).toStrictEqual({ data: { clock: 1 } });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { serializedDoc: replay(original, edits), clock: 1 },
      batches: [],
    });
    expect(trim.mock.calls).toStrictEqual([[1], [1]]);
  });
});

test("repeated failures wait for another 100 accepted operations after the first retry", async () => {
  const trim = vi.fn().mockImplementation(() => {
    throw new Error("trim failed");
  });
  const { provider, reads } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const first = batch(100);
    await T.push(docId, first);
    await T.push(docId, []);
    expect(trim).toHaveBeenCalledTimes(2);

    const before = reads.log;
    const edits = batch(10);
    for (const edit of edits) await T.push(docId, [edit]);
    await T.push(docId, []);
    expect(reads.log).toBe(before);
    const more = batch(89);
    await T.sync({ docId, clock: 11, operations: more });
    expect(trim).toHaveBeenCalledTimes(2);

    trim.mockReset();
    const last = batch(1);
    await T.push(docId, last);
    const snapshot = replay(original, [...first, ...edits, ...more, ...last]);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { clock: 13, serializedDoc: snapshot },
      batches: [],
    });
    const next = batch(100);
    await T.push(docId, next);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { clock: 14, serializedDoc: replay(snapshot, next) },
      batches: [],
    });
  });
});

test("a new snapshot clears the previous snapshot's retry threshold", async () => {
  const trim = vi.fn().mockImplementation(() => {
    throw new Error("trim failed");
  });
  const { provider } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const first = batch(100);
    await T.push(docId, first);
    await T.push(docId, []);
    const snapshot = replay(original, first);
    await provider.transaction(write, async (ctx) => {
      expect(trim).toHaveBeenCalledTimes(2);
      trim.mockReset();
      await ctx.saveSerializedDoc({ docId, clock: 1, serializedDoc: snapshot });
      await ctx.deleteOperations({ docId, count: 1 });
    });
    const next = batch(100);
    await T.sync({ docId, clock: 1, operations: next });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { clock: 2, serializedDoc: replay(snapshot, next) },
      batches: [],
    });
  });
});

test("a concurrent append waiting for the lock survives the trim and counts toward the next one", async () => {
  const trim = vi.fn();
  const { provider, hold } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const first = batch(100);
    const late = batch(99);
    hold({ transaction: 2, until: 3 });
    await T.push(docId, first);
    await provider.transaction(write, (ctx) =>
      ctx.saveOperations({ docId, operations: late }),
    );
    const snapshot = replay(original, first);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { clock: 1, serializedDoc: snapshot },
      batches: [late],
    });
    const last = batch(1);
    expect(await T.push(docId, last)).toMatchObject({
      data: { needsSerializedDoc: true },
    });
    expect(await T.sync({ docId, clock: 1, operations: last })).toMatchObject({
      data: { clock: 3, operations: late },
    });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: {
        clock: 3,
        serializedDoc: replay(snapshot, [...late, ...last]),
      },
      batches: [],
    });
    expect(trim.mock.calls).toStrictEqual([[1], [2]]);
  });
});

test("compaction includes a batch committed between the acknowledgement and the lock", async () => {
  const { provider } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const first = batch(100);
    const outside = batch(2);
    const append = new Promise((resolve) => {
      T.server.onSyncRequest(() =>
        resolve(
          provider.transaction(write, (ctx) =>
            ctx.saveOperations({ docId, operations: outside }),
          ),
        ),
      );
    });
    await T.push(docId, first);
    expect(await append).toBe(2);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: {
        clock: 2,
        serializedDoc: replay(original, [...first, ...outside]),
      },
      batches: [],
    });
  });
});

test("two simultaneous readers of an existing log share a single compaction", async () => {
  const trim = vi.fn();
  const { provider } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const edits = batch(100);
    await provider.transaction(write, (ctx) =>
      ctx.saveOperations({ docId, operations: edits }),
    );
    const [first, second] = await Promise.all([
      T.sync({ docId }),
      T.sync({ docId }),
    ]);
    expect(first.data).toMatchObject({
      operations: edits,
      serializedDoc: original,
    });
    expect(second.data).toMatchObject({
      operations: [],
      serializedDoc: replay(original, edits),
    });
    expect(trim.mock.calls).toStrictEqual([[1]]);
  });
});

test("a log without a snapshot waits for one before trying to compact", async () => {
  const { provider, reads } = createHoldableProvider();
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const edits = batch(100);
    await T.sync({ docId, operations: edits });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: undefined,
      batches: [edits],
    });
    expect(await T.sync({ docId })).toStrictEqual({
      data: { docId, clock: 1, serializedDoc: null, operations: edits },
    });
    const before = { ...reads };
    const tail = batch(3);
    for (const edit of tail) await T.push(docId, [edit]);
    expect(reads).toStrictEqual(before);

    const serializedDoc = binding.serialize(binding.create("test", docId).doc);
    await T.sync({ docId, serializedDoc });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: {
        clock: 4,
        serializedDoc: replay(serializedDoc, [...edits, ...tail]),
      },
      batches: [],
    });
  });
});

test("a competing snapshot leaves only its uncovered suffix in the budget", async () => {
  const trim = vi.fn();
  const { provider } = createHoldableProvider(trim);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const prefix = batch(60);
    const snapshot = replay(original, prefix);
    await T.push(docId, prefix);
    const suffix = batch(40);
    const competing = new Promise((resolve) => {
      const unsubscribe = T.server.onSyncRequest(() => {
        unsubscribe();
        resolve(
          provider.transaction(write, async (ctx) => {
            await ctx.saveSerializedDoc({
              docId,
              serializedDoc: snapshot,
              clock: 1,
            });
            await ctx.deleteOperations({ docId, count: 1 });
          }),
        );
      });
    });
    await T.push(docId, suffix);
    await competing;
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { serializedDoc: snapshot, clock: 1 },
      batches: [suffix],
    });
    const rest = batch(60);
    await T.push(docId, rest);
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: {
        serializedDoc: replay(snapshot, [...suffix, ...rest]),
        clock: 3,
      },
      batches: [],
    });
    expect(trim.mock.calls).toStrictEqual([[1], [2]]);
  });
});

test("a rejected append advances neither the clock nor the count", async () => {
  const { provider } = createHoldableProvider();
  const transact = provider.transaction.bind(provider);
  await testWrapper({ auth, provider }, async (T) => {
    await T.waitForConnect();
    const original = await T.seedDocument(docId, 0);
    const first = batch(99);
    const last = batch(1);
    await T.push(docId, first);
    provider.transaction = (request, callback) =>
      transact(request, async (ctx) => {
        await callback(ctx);
        throw new Error("commit failed");
      });
    expect(await T.push(docId, last)).toMatchObject({
      error: { type: "DatabaseError" },
    });
    provider.transaction = transact;
    expect(await T.push(docId, [])).toStrictEqual({ data: { clock: 1 } });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: { serializedDoc: original, clock: 0 },
      batches: [first],
    });
    expect(await T.push(docId, last)).toStrictEqual({ data: { clock: 2 } });
    expect(await T.storedState(docId)).toStrictEqual({
      snapshot: {
        serializedDoc: replay(original, [...first, ...last]),
        clock: 2,
      },
      batches: [],
    });
  });
});
