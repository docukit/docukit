import type { DocSyncClient } from "../../index.js";
import { request } from "../../utils/request.js";
import { DocSyncError } from "../../utils/DocSyncError.js";
import {
  invalidateDeletedDoc,
  receiveDeletion,
} from "../serverInitiated/deleted.js";
import { handleSync } from "./sync/sync.js";

export async function enqueueDeletion<
  D extends object,
  S extends object,
  O extends object,
>(
  client: DocSyncClient<D, S, O>,
  { docId, condition }: { docId: string; condition?: string },
) {
  if (!docId) throw new Error("A document ID is required");
  const { provider } = await client["_localPromise"];
  if (client["_deletions"].has(docId)) {
    await receiveDeletion(client, docId);
    return "deleted" as const;
  }
  // The caller can close the app as soon as the offline request resolves.
  // Persist edits that are still in the debounce window before queuing it.
  await client["_flushLocalOperations"](docId, { sync: false });
  const status = await provider.transaction("readwrite", async (ctx) => {
    const store = ctx.deletion;
    if (!store) throw new Error("Local provider does not support deletion");
    const previous = await store.get(docId);
    if (previous?.status === "deleted") return previous.status;
    if (previous?.status === "pending") {
      if (previous.condition !== condition)
        throw new Error("Another deletion is pending for this ID");
      return previous.status;
    }
    await store.save({
      docId,
      requestId: crypto.randomUUID(),
      status: "pending",
      ...(condition !== undefined && { condition }),
    });
    return "pending" as const;
  });
  if (status === "deleted") invalidateDeletedDoc(client, docId);
  else {
    client["_bcHelper"]?.broadcast({ type: "DELETION_CHANGED", docId });
    sendDeletion(client, docId);
    client["_events"].emit("deletion", { docId, status });
  }
  return status;
}

async function deliver<D extends object, S extends object, O extends object>(
  client: DocSyncClient<D, S, O>,
  docId: string,
  generation: number,
) {
  const { provider } = await client["_localPromise"];
  const record = await provider.transaction("readonly", async (ctx) =>
    ctx.deletion?.get(docId),
  );
  if (record?.status === "deleted") return invalidateDeletedDoc(client, docId);
  const socket = client["_socket"];
  if (
    record?.status !== "pending" ||
    client["_deletions"].has(docId) ||
    !socket.connected ||
    generation !== client["_connectionGeneration"]
  )
    return;
  const { requestId, condition } = record;
  const intent = {
    docId,
    requestId,
    ...(condition !== undefined && { condition }),
  };
  // Release the cross-tab lock immediately if this connection dies, even
  // when the acknowledgement callback never runs.
  let off: (() => void) | undefined;
  const disconnected = new Promise<undefined>((resolve) => {
    off = client.on("disconnect", () => resolve(undefined));
  });
  const response = await Promise.race([
    request(socket, "delete-doc", intent),
    disconnected,
  ])
    .finally(() => off?.())
    .catch((cause: unknown) => {
      return new DocSyncError("NetworkError", "Deletion acknowledgement lost", {
        cause,
      });
    });
  if (!response || generation !== client["_connectionGeneration"]) return;
  if (!(response instanceof Error) && response.status === "deleted") {
    await receiveDeletion(client, docId);
    return;
  }
  // A separate doc-deleted notification may have beaten this response.
  const outcome = await provider.transaction("readwrite", async (ctx) => {
    const store = ctx.deletion;
    const current = await store?.get(docId);
    if (current?.status === "deleted" || client["_deletions"].has(docId))
      return "deleted";
    if (
      !store ||
      current?.status !== "pending" ||
      current.requestId !== requestId
    )
      return;
    if (response instanceof Error) throw response;
    if (response.status !== "denied")
      throw new DocSyncError(
        "DatabaseError",
        "Server did not confirm deletion",
      );
    await store.save({ docId, status: "denied" });
    return "denied";
  });
  if (outcome === "deleted") invalidateDeletedDoc(client, docId);
  if (
    outcome === "denied" &&
    !client["_deletions"].has(docId) &&
    !client["_docsCache"].get(docId)?.deleted
  ) {
    client["_bcHelper"]?.broadcast({ type: "DELETION_CHANGED", docId });
    void handleSync(client, docId);
    client["_events"].emit("deletion", { docId, status: "denied" });
  }
}

function sendDeletion<D extends object, S extends object, O extends object>(
  client: DocSyncClient<D, S, O>,
  docId: string,
) {
  const running = client["_deleteRequests"];
  if (!client["_socket"].connected || running.has(docId)) return;
  const generation = client["_connectionGeneration"];
  const task = client["_localPromise"]
    .then(async ({ identity }) => {
      const run = () => deliver(client, docId, generation);
      const name = JSON.stringify(["docsync-delete", identity.userId, docId]);
      await (globalThis.navigator?.locks?.request(name, run) ?? run());
    })
    .catch((cause: unknown) => {
      if (
        generation !== client["_connectionGeneration"] ||
        client["_deletions"].has(docId) ||
        client["_docsCache"].get(docId)?.deleted
      )
        return;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      client["_events"].emit("deletion", { docId, status: "error", error });
    })
    .finally(() => {
      if (running.get(docId) === task) running.delete(docId);
    });
  running.set(docId, task);
}

/** On connect drain the queue. A broadcast only asks us to recheck one ID. */
export async function resumeDeletions<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>, docId?: string) {
  try {
    if (docId === undefined) {
      const { provider } = await client["_localPromise"];
      const pending = await provider.transaction("readonly", async (ctx) =>
        ctx.deletion?.listPending(),
      );
      for (const id of pending ?? []) sendDeletion(client, id);
      return;
    }
    const status = (await client.getDeletion({ docId }))?.status;
    if (!status) return;
    if (status === "pending") sendDeletion(client, docId);
    if (status === "denied") void handleSync(client, docId);
    client["_events"].emit("deletion", { docId, status });
  } catch (cause) {
    const error = new DocSyncError("DatabaseError", "Cannot read deletions", {
      cause,
    });
    client["_events"].emit("deletion", {
      ...(docId && { docId }),
      status: "error",
      error,
    });
  }
}
