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

  return {
    transaction<T>(
      { mode, docId }: { mode: "readonly" | "readwrite"; docId: string },
      callback: (ctx: ServerProviderContext<S, O>) => Promise<T>,
    ): Promise<T> {
      // Publish the marker and any log removal only if the callback succeeds.
      let deleting = false;
      let remainingBatches: { operations: O[]; clock: number }[] | undefined;
      function batchesFor(id: string) {
        if (id !== docId) throw new Error("Unexpected document ID");
        return remainingBatches ?? operationsMap.get(id) ?? [];
      }
      function snapshotForWrite(id: string) {
        const snapshot = docs.get(id);
        if (deleting || (snapshot && "deleted" in snapshot))
          throw new Error("Document deleted");
        return snapshot;
      }

      const ctx: ServerProviderContext<S, O> = {
        deleteSerializedDoc(request) {
          if (mode !== "readwrite" || request.docId !== docId)
            return Promise.resolve(false);
          deleting = true;
          return Promise.resolve(true);
        },
        getSerializedDoc: ({ docId: id }) =>
          Promise.resolve(
            deleting && id === docId ? { deleted: true } : docs.get(id),
          ),

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        getOperations: async ({ docId: id, clock }) => {
          return batchesFor(id)
            .filter((op) => op.clock > clock)
            .map((op) => op.operations);
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        deleteOperations: async ({ docId: id, count }) => {
          if (mode !== "readwrite" || id !== docId)
            throw new Error("Invalid operation deletion");
          remainingBatches = count === "all" ? [] : batchesFor(id).slice(count);
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        saveOperations: async ({ docId, operations }) => {
          const snapshotClock = snapshotForWrite(docId)?.clock ?? 0;
          const batches = batchesFor(docId);
          if (operations.length === 0) {
            // A trimmed log must not rewind the clock of the document.
            return Math.max(snapshotClock, batches.at(-1)?.clock ?? 0);
          }

          const newClock = nextClock(docId, snapshotClock);
          batches.push({ operations, clock: newClock });
          if (!remainingBatches) operationsMap.set(docId, batches);
          return newClock;
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        saveSerializedDoc: async ({ docId, serializedDoc, clock }) => {
          snapshotForWrite(docId);
          docs.set(docId, { serializedDoc, clock });
        },
      };

      if (mode === "readonly") return callback(ctx);

      const previous = queueByDocId.get(docId) ?? Promise.resolve();
      const result = previous.then(async () => {
        const value = await callback(ctx);
        if (deleting) {
          docs.set(docId, { deleted: true });
          clockCounterByDocId.delete(docId);
        }
        if (remainingBatches?.length)
          operationsMap.set(docId, remainingBatches);
        else if (remainingBatches) operationsMap.delete(docId);
        return value;
      });
      const settled = result.then(
        () => undefined,
        () => undefined,
      );
      queueByDocId.set(docId, settled);
      void settled.then(() => {
        if (queueByDocId.get(docId) === settled) queueByDocId.delete(docId);
      });
      return result;
    },
  };
}
