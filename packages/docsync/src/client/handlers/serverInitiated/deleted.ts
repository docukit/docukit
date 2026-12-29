import type { DocSyncClient } from "../../index.js";
import { DocSyncError } from "../../utils/DocSyncError.js";

export function invalidateDeletedDoc<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>, docId: string) {
  clearTimeout(client["_localOpsBatchState"].get(docId)?.timeout);
  client["_localOpsBatchState"].delete(docId);
  const entry = client["_docsCache"].get(docId);
  if (!entry || entry.deleted) return false;
  entry.deleted = true;
  const previous = entry.promisedDoc;
  entry.promisedDoc = Promise.resolve(undefined);
  client["_clearDocState"](docId);
  clearTimeout(entry.stream?.gapTimer);
  delete entry.stream;
  entry.presence = {};
  void previous.then(
    (doc) => {
      if (doc) client["_docBinding"].dispose(doc);
    },
    () => undefined,
  );
  client["_emitQueryResult"](docId, {
    status: "success",
    fetchStatus: "idle",
    data: { docId, deleted: true },
  });
  for (const listener of entry.presenceListeners) listener(entry.presence);
  return true;
}

/** Run once per client even if the socket and another tab both report the commit. */
export function receiveDeletion<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>, docId: string) {
  const active = client["_deletions"];
  const current = active.get(docId);
  if (current && current !== "retry") return current;
  if (!current && client["_docsCache"].get(docId)?.deleted)
    return Promise.resolve();
  const task = (async () => {
    try {
      const { provider } = await client["_localPromise"];
      const changed = await provider.transaction("readwrite", async (ctx) => {
        if (await ctx.isDeleted({ docId })) return false;
        await ctx.deleteSerializedDoc({ docId });
        const batches = await ctx.getOperations({ docId });
        await ctx.deleteOperations({ docId, ids: batches.map((b) => b.id) });
        await ctx.deleteServerOperations({ docId, clock: Infinity });
        return true;
      });
      if (changed)
        client["_bcHelper"]?.broadcast({ type: "DELETION_CHANGED", docId });
    } catch (cause) {
      const error = new DocSyncError(
        "DatabaseError",
        "Could not persist document deletion",
        { cause },
      );
      active.set(docId, "retry");
      client["_events"].emit("deletion", { docId, status: "error", error });
      return;
    }
    active.delete(docId);
    client["_events"].emit("deletion", { docId, status: "deleted" });
  })();
  active.set(docId, task);
  // The server has already committed. A local storage failure cannot undo it.
  invalidateDeletedDoc(client, docId);
  return task;
}
