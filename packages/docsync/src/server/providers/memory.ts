import type {
  DeletionActor,
  ServerProvider,
  ServerProviderContext,
} from "../types.js";

/**
 * In-memory server provider for testing.
 * Stores documents and operations in memory - data is lost when the process ends.
 * `readwrite` transactions on the same document run one at a time.
 */
export function inMemoryServerProvider<
  S extends object = never,
  O extends object = never,
>(options?: {
  canDelete: (args: DeletionActor & { docId: string }) => boolean;
}): ServerProvider<S, O> {
  const docs = new Map<
    string,
    { serializedDoc: S; clock: number } | { deleted: true }
  >();
  const operationsMap = new Map<string, { operations: O; clock: number }[]>();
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
      let deleting = false;
      function snapshotForWrite(id: string) {
        const snapshot = docs.get(id);
        if (deleting || (snapshot && "deleted" in snapshot))
          throw new Error("Document deleted");
        return snapshot;
      }

      const ctx: ServerProviderContext<S, O> = {
        deleteDoc: (request) => {
          if (
            mode !== "readwrite" ||
            request.docId !== docId ||
            !options?.canDelete(request)
          )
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
          if (deleting && id === docId) return [];
          const allOps = operationsMap.get(id) ?? [];
          const serverOps = allOps
            .filter((op) => op.clock > clock)
            .map((op) => [op.operations]);
          return serverOps;
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        deleteOperations: async ({ docId, count }) => {
          const allOps = operationsMap.get(docId) ?? [];
          allOps.splice(0, count);
          if (allOps.length === 0) {
            operationsMap.delete(docId);
          } else {
            operationsMap.set(docId, allOps);
          }
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        saveOperations: async ({ docId, operations }) => {
          const snapshotClock = snapshotForWrite(docId)?.clock ?? 0;
          if (operations.length === 0) {
            const allOps = operationsMap.get(docId) ?? [];
            // A trimmed log must not rewind the clock of the document.
            return Math.max(snapshotClock, ...allOps.map((op) => op.clock));
          }

          const newClock = nextClock(docId, snapshotClock);
          const docOps = operationsMap.get(docId) ?? [];
          for (const op of operations) {
            docOps.push({ operations: op, clock: newClock });
          }
          operationsMap.set(docId, docOps);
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
          operationsMap.delete(docId);
          clockCounterByDocId.delete(docId);
        }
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
