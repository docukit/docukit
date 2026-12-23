import { openDB, type DBSchema } from "idb";
import type { SerializedDocPayload } from "../../shared/types.js";
import { STORAGE_VERSION } from "../../shared/version.js";
import type { ClientProvider, Identity, DeletionRecord } from "../types.js";

type StoredDeletion =
  | DeletionRecord
  | { docId: string; status: "pending" | "denied" };

interface DocNodeIDB<S extends object, O extends object> extends DBSchema {
  // Only present when upgrading a database created by the earlier v5 draft.
  deletions: { key: string; value: StoredDeletion };
  docs: {
    key: string;
    value: SerializedDocPayload<S> | StoredDeletion;
    indexes: {
      clock_idx: number;
      deletion_idx: [string, string];
      pending_idx: string;
    };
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
  // Each user gets their own database for isolation and performance.
  const dbName = `docsync:v${STORAGE_VERSION}:${identity.userId}`;
  const dbPromise = openDB<DocNodeIDB<S, O>>(dbName, 3, {
    upgrade(db, oldVersion, _version, tx) {
      if (oldVersion === 0) {
        db.createObjectStore("docs", { keyPath: "docId" }).createIndex(
          "clock_idx",
          "clock",
        );
        db.createObjectStore("operations", { autoIncrement: true }).createIndex(
          "docId_idx",
          "docId",
        );
      }
      const docs = tx.objectStore("docs");
      // Index migrated requests so a later client can resume them without another upgrade.
      docs.createIndex("deletion_idx", ["docId", "status"]);
      docs.createIndex("pending_idx", "requestId");
      if (oldVersion === 2) {
        // Only the draft used a separate store. Keep queued requests and
        // replace confirmed deletions with content-free markers.
        const migrate = async () => {
          let cursor = await tx.objectStore("deletions").openCursor();
          while (cursor) {
            const { key: docId, value } = cursor;
            if (value.status === "deleted")
              await docs.put({ docId, status: "deleted" });
            else await docs.put({ ...(await docs.get(docId)), ...value });
            cursor = await cursor.continue();
          }
          db.deleteObjectStore("deletions");
        };
        void migrate().catch(() => tx.abort());
      }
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
      const getSerializedDoc = async ({ docId }: { docId: string }) => {
        const row = await docs.get(docId);
        if (!row || !("serializedDoc" in row)) return;
        return { docId, clock: row.clock, serializedDoc: row.serializedDoc };
      };

      try {
        const result = await callback({
          deletion: {
            async get(docId) {
              if ((await deletions.getKey([docId, "deleted"])) !== undefined)
                return { docId, status: "deleted" };
            },
            async save({ docId }) {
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
            const { docId } = payload;
            const prior = await deletions.get(
              IDBKeyRange.bound([docId, ""], [docId, "\uffff"]),
            );
            if (prior && "status" in prior && prior.status === "deleted")
              return;
            await docs.put({ ...prior, ...payload });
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
