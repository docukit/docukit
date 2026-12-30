import type { ServerProvider, ServerProviderContext } from "../types.js";

/**
 * In-memory server provider for testing. Allows server deletions for any user.
 * Stores documents and operations in memory - data is lost when the process ends.
 * `readwrite` transactions on the same document run one at a time.
 */
export function inMemoryServerProvider<
  S extends object = never,
  O extends object = never,
>(): ServerProvider<S, O> {
  const docs = new Map<
    string,
    { serializedDoc: S; clock: number } | { deleted: true }
  >();
  const operationsMap = new Map<string, { operations: O[]; clock: number }[]>();
  const clockCounterByDocId = new Map<string, number>();
  const queueByDocId = new Map<string, Promise<void>>();

  function nextClock(docId: string, snapshotClock: number): number {
    // A snapshot can arrive with a clock this counter never reached, e.g. a
    // client restoring a doc the server lost. New batches must go after it.
    const current = Math.max(
      clockCounterByDocId.get(docId) ?? 0,
      snapshotClock,
    );
    const next = current + 1;
    clockCounterByDocId.set(docId, next);
    return next;
  }

  // Reserve all IDs together so overlapping batches cannot deadlock.
  function write<T>(ids: readonly string[], run: () => Promise<T>) {
    const previous = ids.map((id) => queueByDocId.get(id) ?? Promise.resolve());
    const result = Promise.all(previous).then(run);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    for (const docId of ids) queueByDocId.set(docId, settled);
    void settled.then(() => {
      for (const docId of ids) {
        if (queueByDocId.get(docId) === settled) queueByDocId.delete(docId);
      }
    });

    return result;
  }

  return {
    transaction<T>(
      {
        mode,
        docIds,
      }: { mode: "readonly" | "readwrite"; docIds: readonly string[] },
      callback: (ctx: ServerProviderContext<S, O>) => Promise<T>,
    ): Promise<T> {
      // Deletions wait here until the callback ends, so an error undoes them.
      const deleted = new Set<string>();
      const remainingBatches = new Map<
        string,
        { operations: O[]; clock: number }[]
      >();
      function batchesFor(id: string) {
        if (!docIds.includes(id)) throw new Error("Unexpected document ID");
        return remainingBatches.get(id) ?? operationsMap.get(id) ?? [];
      }

      const ctx: ServerProviderContext<S, O> = {
        isDeleted: ({ docId }) => {
          const doc = docs.get(docId);
          return Promise.resolve(
            deleted.has(docId) || (doc !== undefined && "deleted" in doc),
          );
        },

        getSerializedDoc: ({ docId }) =>
          Promise.resolve(
            deleted.has(docId) ? { deleted: true } : docs.get(docId),
          ),

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        getOperations: async ({ docId: id, clock }) => {
          return batchesFor(id)
            .filter((op) => op.clock > clock)
            .map((op) => op.operations);
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        deleteOperations: async ({ docId, count }) => {
          if (mode !== "readwrite")
            throw new Error("Invalid operation deletion");
          remainingBatches.set(
            docId,
            count === "all" ? [] : batchesFor(docId).slice(count),
          );
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        saveOperations: async ({ docId, operations }) => {
          const snapshot = docs.get(docId);
          const snapshotClock =
            snapshot && "clock" in snapshot ? snapshot.clock : 0;
          const batches = batchesFor(docId);
          if (operations.length === 0) {
            // A trimmed log must not rewind the clock of the document.
            return Math.max(snapshotClock, batches.at(-1)?.clock ?? 0);
          }

          const newClock = nextClock(docId, snapshotClock);
          batches.push({ operations, clock: newClock });
          if (!remainingBatches.has(docId)) operationsMap.set(docId, batches);
          return newClock;
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        saveSerializedDoc: async ({ docId, serializedDoc, clock }) => {
          docs.set(docId, { serializedDoc, clock });
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        deleteSerializedDoc: async ({ docId }) => {
          deleted.add(docId);
        },

        prepareDeletion: ({ docIds }) => Promise.resolve({ allowed: docIds }),
      };

      if (mode === "readonly") return callback(ctx);

      return write(docIds, async () => {
        const value = await callback(ctx);
        for (const [docId, batches] of remainingBatches) {
          if (batches.length) operationsMap.set(docId, batches);
          else operationsMap.delete(docId);
        }
        for (const docId of deleted) {
          docs.set(docId, { deleted: true });
          clockCounterByDocId.delete(docId);
        }
        return value;
      });
    },
  };
}
