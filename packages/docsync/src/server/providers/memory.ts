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
  type Snapshot = { serializedDoc: S; clock: number } | { deleted: true };
  type Batch = { operations: O[]; clock: number };
  const docs = new Map<string, Snapshot>();
  const operationsMap = new Map<string, Batch[]>();
  const queueByDocId = new Map<string, Promise<void>>();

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
      // Publish the snapshot, trims and appends together only after commit.
      // Stage appends separately so a write never copies the existing log.
      const snapshots = new Map<string, Snapshot>();
      const remainingBatches = new Map<string, Batch[]>();
      const appends = new Map<string, Batch[]>();
      const snapshotFor = (id: string) => snapshots.get(id) ?? docs.get(id);
      function batchesFor(id: string) {
        if (!docIds.includes(id)) throw new Error("Unexpected document ID");
        return remainingBatches.get(id) ?? operationsMap.get(id) ?? [];
      }
      function allBatches(id: string) {
        const batches = batchesFor(id);
        const added = appends.get(id);
        return added ? batches.concat(added) : batches;
      }

      const ctx: ServerProviderContext<S, O> = {
        isDeleted: ({ docId }) => {
          const doc = snapshotFor(docId);
          return Promise.resolve(doc !== undefined && "deleted" in doc);
        },

        getSerializedDoc: ({ docId }) => Promise.resolve(snapshotFor(docId)),

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        getOperations: async ({ docId: id, clock }) => {
          return allBatches(id)
            .filter((op) => op.clock > clock)
            .map((op) => op.operations);
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        deleteOperations: async ({ docId, count }) => {
          if (mode !== "readwrite")
            throw new Error("Invalid operation deletion");
          remainingBatches.set(
            docId,
            count === "all" ? [] : allBatches(docId).slice(count),
          );
          appends.delete(docId);
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        saveOperations: async ({ docId, operations }) => {
          const snapshot = snapshotFor(docId);
          const snapshotClock =
            snapshot && "clock" in snapshot ? snapshot.clock : 0;
          const batches = batchesFor(docId);
          const added = appends.get(docId) ?? [];
          const current = Math.max(
            snapshotClock,
            added.at(-1)?.clock ?? batches.at(-1)?.clock ?? 0,
          );
          if (!operations.length) return current;

          const clock = current + 1;
          added.push({ operations, clock });
          appends.set(docId, added);
          return clock;
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        saveSerializedDoc: async ({ docId, serializedDoc, clock }) => {
          snapshots.set(docId, { serializedDoc, clock });
        },

        // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
        deleteSerializedDoc: async ({ docId }) => {
          snapshots.set(docId, { deleted: true });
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
        for (const [docId, added] of appends) {
          const batches = operationsMap.get(docId);
          if (batches) {
            for (const batch of added) batches.push(batch);
          } else operationsMap.set(docId, added);
        }
        for (const [docId, snapshot] of snapshots) docs.set(docId, snapshot);
        return value;
      });
    },
  };
}
