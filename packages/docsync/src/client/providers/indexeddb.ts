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
      const operations = db.createObjectStore("operations", {
        autoIncrement: true,
      });
      operations.createIndex("docId_idx", "docId");
    },
  });

  return {
    async transaction(mode, callback) {
      const db = await dbPromise;

      // Cast as readwrite to support all context operations in compile time
      const tx = db.transaction(["docs", "operations"], mode as "readwrite");
      const docs = tx.objectStore("docs");
      const operations = tx.objectStore("operations");
      const deletions = docs.index("deletion_idx");
      // Reuse the client's check only within this transaction. A deletion
      // scheduled while getKey is pending takes precedence over its result.
      const deleted = new Map<string, boolean>();
      const checkDeletion = async (docId: string) => {
        if (deleted.has(docId)) return;
        const key = await deletions.getKey([docId, "deleted"]);
        if (!deleted.has(docId)) deleted.set(docId, key !== undefined);
      };
      const getSerializedDoc = async ({ docId }: { docId: string }) => {
        const row = await docs.get(docId);
        if (!row || !("serializedDoc" in row)) return;
        return { docId, clock: row.clock, serializedDoc: row.serializedDoc };
      };

      try {
        const result = await callback({
          deletion: {
            async get(docId) {
              await checkDeletion(docId);
              if (deleted.get(docId)) return { docId, status: "deleted" };
            },
            async save({ docId }) {
              deleted.set(docId, true);
              await docs.put({ docId, status: "deleted" });
              const ids = await operations.index("docId_idx").getAllKeys(docId);
              await Promise.all(ids.map((id) => operations.delete(id)));
            },
          },
          async listClocks(arg) {
            const wanted = arg?.docIds && new Set(arg.docIds);
            const clocks: Array<{ docId: string; clock: number }> = [];
            let cursor = await docs.index("clock_idx").openKeyCursor();
            while (cursor) {
              if (!wanted || wanted.has(cursor.primaryKey))
                clocks.push({ docId: cursor.primaryKey, clock: cursor.key });
              cursor = await cursor.continue();
            }
            return clocks;
          },

          getSerializedDoc,
          async saveSerializedDoc(payload) {
            await checkDeletion(payload.docId);
            if (deleted.get(payload.docId)) return;
            await docs.put(payload);
          },

          async getOperations({ docId }) {
            // TODO: maybe the binding should join these batches here, to send
            // less. For DocNode, see `mergeOperations` in its `operations.ts`:
            // `crdt()` needs a new format for it first.
            const index = operations.index("docId_idx");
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

          async saveOperations({ docId, operations: batch }) {
            await checkDeletion(docId);
            if (deleted.get(docId)) return;
            await operations.add({ operations: batch, docId });
          },

          async deleteOperations({ ids }) {
            await Promise.all(ids.map((id) => operations.delete(id)));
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
