import { openDB, type DBSchema } from "idb";
import type { SerializedDocPayload } from "../../shared/types.js";
import { STORAGE_VERSION } from "../../shared/version.js";
import type { ClientProvider, Identity, DeletionRecord } from "../types.js";

interface DocNodeIDB<S extends object, O extends object> extends DBSchema {
  deletions: {
    key: string;
    value: DeletionRecord;
    indexes: { status: string };
  };
  recovery: {
    key: number;
    value: { docId: string; serializedDoc: S };
    indexes: { docId_idx: string };
  };
  docs: {
    key: string; // docId
    value: SerializedDocPayload<S>;
    indexes: { clock_idx: number };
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
  const dbPromise = openDB<DocNodeIDB<S, O>>(dbName, 2, {
    upgrade(db, oldVersion) {
      db.createObjectStore("deletions").createIndex("status", "status");
      db.createObjectStore("recovery", { autoIncrement: true }).createIndex(
        "docId_idx",
        "docId",
      );
      if (oldVersion > 0) return;
      const docs = db.createObjectStore("docs", { keyPath: "docId" });
      docs.createIndex("clock_idx", "clock");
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
      const tx = db.transaction(
        ["docs", "operations", "deletions", "recovery"],
        mode as "readwrite",
      );

      try {
        const result = await callback({
          deletion: {
            get: (docId) => tx.objectStore("deletions").get(docId),
            listPending: () =>
              tx.objectStore("deletions").index("status").getAllKeys("pending"),
            async saveRequest(record) {
              await tx.objectStore("deletions").put(record, record.docId);
            },
            async markDeleted(docId) {
              await tx
                .objectStore("deletions")
                .put({ status: "deleted" }, docId);
              await tx.objectStore("docs").delete(docId);
            },
            async saveRecovery(docId, serializedDoc) {
              await tx.objectStore("recovery").add({ docId, serializedDoc });
            },
            async readRecovery(docId) {
              const copies = await tx
                .objectStore("recovery")
                .index("docId_idx")
                .getAll(docId);
              return copies.map((copy) => copy.serializedDoc);
            },
            async discardRecovery(docId) {
              const store = tx.objectStore("recovery");
              const keys = await store.index("docId_idx").getAllKeys(docId);
              await Promise.all(keys.map((key) => store.delete(key)));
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
            const store = tx.objectStore("docs");
            return await store.get(docId);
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
        // A thrown callback (e.g. binding serialization) does not abort IDB.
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
