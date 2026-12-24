import { openDB, type DBSchema } from "idb";
import type { SerializedDocPayload } from "../../shared/types.js";
import { VERSION } from "../../shared/version.js";
import type { ClientProvider, Identity, DeletionRecord } from "../types.js";

interface DocNodeIDB<S extends object, O extends object> extends DBSchema {
  docs: {
    key: string;
    value: SerializedDocPayload<S> | DeletionRecord;
    indexes: { clock_idx: number; deletion_idx: [string, string] };
  };
  operations: {
    key: number;
    value: { operations: O[]; docId: string };
    indexes: { docId_idx: string };
  };
}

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
    },
  });

  return {
    async transaction(mode, callback) {
      const db = await dbPromise;

      // Cast as readwrite to support all context operations in compile time
      const tx = db.transaction(["docs", "operations"], mode as "readwrite");

      try {
        const result = await callback({
          deletion: {
            async get(docId) {
              const index = tx.objectStore("docs").index("deletion_idx");
              const key = await index.getKey([docId, "deleted"]);
              if (key !== undefined) return { docId, status: "deleted" };
            },
            async save({ docId }) {
              await tx.objectStore("docs").put({ docId, status: "deleted" });
              const operations = tx.objectStore("operations");
              const ids = await operations.index("docId_idx").getAllKeys(docId);
              await Promise.all(ids.map((id) => operations.delete(id)));
            },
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
