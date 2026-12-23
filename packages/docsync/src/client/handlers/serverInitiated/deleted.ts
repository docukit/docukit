import type { DocSyncClient } from "../../index.js";
import { DocSyncError } from "../../utils/DocSyncError.js";
import { dispatchLocalQueryError } from "../../utils/dispatchDocQueryAction.js";
import { clearSyncRetry } from "../../utils/syncRetry.js";

/** The marker, removal and any local rescue copy must commit together. */
async function persistDeletion<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>, docId: string) {
  const { provider } = await client["_localPromise"];
  const binding = client["_docBinding"];
  await client["_flushLocalOperations"](docId, { sync: false });
  return provider.transaction("readwrite", async (ctx) => {
    const store = ctx.deletion;
    if (!store) throw new Error("Local provider does not support deletion");
    if ((await store.get(docId))?.status === "deleted") return false;
    const stored = await ctx.getSerializedDoc({ docId });
    const batches = await ctx.getOperations({ docId });
    if (batches.length) {
      if (!stored) throw new Error("Pending edits have no base snapshot");
      const copy = binding.deserialize(stored.serializedDoc, docId);
      try {
        for (const batch of batches) {
          for (const operation of batch.operations)
            binding.applyOperations(copy, operation, { skipUndo: true });
        }
        await store.saveRecovery(docId, binding.serialize(copy));
      } finally {
        binding.dispose(copy);
      }
      await ctx.deleteOperations({
        docId,
        ids: batches.map((batch) => batch.id),
      });
    }
    await store.markDeleted(docId);
    return true;
  });
}

export function invalidateDeletedDoc<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>, docId: string) {
  const entry = client["_docsCache"].get(docId);
  if (!entry || entry.deleted) return;
  entry.deleted = true;
  const previous = entry.promisedDoc;
  entry.promisedDoc = Promise.resolve(undefined);
  clearSyncRetry(client, docId);
  clearTimeout(client["_syncDebounceState"].get(docId)?.timeout);
  client["_syncDebounceState"].delete(docId);
  clearTimeout(client["_presenceDebounceState"].get(docId)?.timeout);
  client["_presenceDebounceState"].delete(docId);
  client["_collabDocIds"].delete(docId);
  entry.presence = {};
  void previous.then(
    (doc) => {
      if (doc) client["_docBinding"].dispose(doc);
    },
    () => undefined,
  );
  client["_emitQueryResult"](docId, {
    status: "error",
    fetchStatus: "idle",
    error: new DocSyncError("DocDeleted", "Document deleted"),
  });
  for (const listener of entry.presenceListeners) listener(entry.presence);
}

/** Run once per client even if the socket and another tab both report the commit. */
export function receiveDeletion<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>, docId: string) {
  const active = client["_deletions"];
  const current = active.get(docId);
  if (current) return current;
  if (client["_docsCache"].get(docId)?.deleted) return Promise.resolve();
  const task = (async () => {
    try {
      const changed = await persistDeletion(client, docId);
      if (changed) client["_bcHelper"]?.broadcast({ type: "DELETED", docId });
      // A tab may have committed the deletion while another was still editing.
      // Save its last live state before disposing the document.
      while (
        client["_localWrites"].has(docId) ||
        client["_localOpsBatchState"].has(docId)
      ) {
        await client["_flushLocalOperations"](docId, { sync: false });
      }
    } catch (cause) {
      const error = new DocSyncError(
        "DatabaseError",
        "Could not persist document deletion",
        { cause },
      );
      dispatchLocalQueryError(client, docId, error);
      client["_events"].emit("deletionError", { docId, error });
      return;
    }
    invalidateDeletedDoc(client, docId);
    client["_events"].emit("docDeleted", { docId });
  })().finally(() => active.delete(docId));
  active.set(docId, task);
  return task;
}
