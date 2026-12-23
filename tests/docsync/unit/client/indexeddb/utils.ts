import { onTestFinished } from "vitest";

export const openTestDatabase = (
  userId: string,
  name = `docsync-${userId}`,
  version?: number,
) =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (version === 2)
        db.createObjectStore("deletions").createIndex("status", "status");
      db.createObjectStore("docs", { keyPath: "docId" }).createIndex(
        "clock_idx",
        "clock",
      );
      db.createObjectStore("operations", { autoIncrement: true }).createIndex(
        "docId_idx",
        "docId",
      );
    };
    request.onsuccess = () => {
      onTestFinished(() => request.result.close());
      resolve(request.result);
    };
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB open failed"));
  });

export const transactionDone = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });
