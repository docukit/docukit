import { openDB, type DBSchema } from "idb";
import type { SerializedDocPayload } from "../../shared/types.js";
import { VERSION } from "../../shared/version.js";
import type { ClientProvider, Identity } from "../types.js";

interface DocNodeIDB<S extends object, O extends object> extends DBSchema {
  docs: {
    key: string;
    value: SerializedDocPayload<S> | { docId: string; status: "deleted" };
    indexes: { clock_idx: number; deletion_idx: [string, string] };
  };
  operations: {
    key: number;
    value: { operations: O[]; docId: string };
    indexes: { docId_idx: string };
  };
  serverOperations: {
    key: [string, number]; // [docId, clock]
    value: { docId: string; clock: number; operations: O[] };
  };
}

const serverOperationsUpTo = (docId: string, clock: number) =>
  IDBKeyRange.bound([docId, -Infinity], [docId, clock]);

/**
 * IndexedDB-backed client provider.
 */
export function indexedDBProvider<S extends object, O extends object>(
  identity: Identity,
): ClientProvider<S, O> {
  // A new database lets older tabs keep their connections open.
  const dbName = `docsync:v${VERSION}:${identity.userId}`;
  const dbPromise = openDB<DocNodeIDB<S, O>>(dbName, 1, {
    upgrade(db) {
      const docs = db.createObjectStore("docs", { keyPath: "docId" });
      docs.createIndex("clock_idx", "clock");
      docs.createIndex("deletion_idx", ["docId", "status"]);
      const operationsStore = db.createObjectStore("operations", {
        autoIncrement: true,
      });
      operationsStore.createIndex("docId_idx", "docId");
      db.createObjectStore("serverOperations", { keyPath: ["docId", "clock"] });
    },
  });

  return {
    async transaction(mode, callback) {
      const db = await dbPromise;

      // Cast as readwrite to support all context operations in compile time
      const tx = db.transaction(
        ["docs", "operations", "serverOperations"],
        mode as "readwrite",
      );

      try {
        const result = await callback({
          async isDeleted({ docId }) {
            const index = tx.objectStore("docs").index("deletion_idx");
            return (await index.getKey([docId, "deleted"])) !== undefined;
          },

          async listClocks(arg) {
            const wanted = arg?.docIds && new Set(arg.docIds);
            const clocks: Array<{ docId: string; clock: number }> = [];
            let cursor = await tx
              .objectStore("docs")
              .index("clock_idx")
              .openKeyCursor();
            while (cursor) {
              if (!wanted || wanted.has(cursor.primaryKey))
                clocks.push({ docId: cursor.primaryKey, clock: cursor.key });
              cursor = await cursor.continue();
            }
            // Server batches stored after a snapshot take its doc further.
            // Their keys are [docId, clock], so the last one of a doc wins.
            const byDocId = new Map(
              clocks.map((entry) => [entry.docId, entry]),
            );
            let batch = await tx
              .objectStore("serverOperations")
              .openKeyCursor();
            let moved = false;
            while (batch) {
              const [docId, clock] = batch.key;
              const entry = byDocId.get(docId);
              if (entry && clock > entry.clock) {
                entry.clock = clock;
                moved = true;
              }
              batch = await batch.continue();
            }
            if (moved) {
              clocks.sort(
                (a, b) =>
                  a.clock - b.clock ||
                  (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0),
              );
            }
            return clocks;
          },

          async getSerializedDoc({ docId }) {
            const row = await tx.objectStore("docs").get(docId);
            if (row && "serializedDoc" in row) return row;
          },

          async saveSerializedDoc(payload) {
            const store = tx.objectStore("docs");
            await store.put(payload);
          },

          async deleteSerializedDoc({ docId }) {
            await tx.objectStore("docs").put({ docId, status: "deleted" });
          },

          async getOperations({ docId }) {
            // TODO: maybe the binding should join these batches here, to send
            // less. For DocNode, see `mergeOperations` in its `operations.ts`:
            // `crdt()` needs a new format for it first.
            const store = tx.objectStore("operations");
            const index = store.index("docId_idx");
            // A cursor reads each batch together with the key the store gave
            // it, so the id always belongs to the operations next to it.
            const batches = [];
            let cursor = await index.openCursor(IDBKeyRange.only(docId));
            while (cursor) {
              batches.push({
                id: cursor.primaryKey,
                operations: cursor.value.operations,
              });
              cursor = await cursor.continue();
            }
            return batches;
          },

          async saveOperations({ docId, operations }) {
            const store = tx.objectStore("operations");
            await store.add({ operations, docId });
          },

          async deleteOperations({ ids }) {
            const store = tx.objectStore("operations");
            await Promise.all(ids.map((id) => store.delete(id)));
          },

          async getServerOperations({ docId }) {
            const batches = await tx
              .objectStore("serverOperations")
              .getAll(serverOperationsUpTo(docId, Infinity));
            return batches.map(({ clock, operations }) => ({
              clock,
              operations,
            }));
          },

          async countServerOperations({ docId }) {
            const store = tx.objectStore("serverOperations");
            const range = serverOperationsUpTo(docId, Infinity);
            const [count, last] = await Promise.all([
              store.count(range),
              store.openKeyCursor(range, "prev"),
            ]);
            return { count, lastClock: last?.key[1] };
          },

          async saveServerOperations(batch) {
            await tx.objectStore("serverOperations").put(batch);
          },

          async deleteServerOperations({ docId, clock }) {
            await tx
              .objectStore("serverOperations")
              .delete(serverOperationsUpTo(docId, clock));
          },
        });
        await tx.done;
        return result;
      } catch (error) {
        // A thrown callback does not abort IDB.
        try {
          tx.abort();
        } catch {
          /* Already finished or aborted by IDB. */
        }
        tx.done.catch(() => void 0);
        throw error;
      }
    },
  };
}
