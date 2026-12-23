import type { DocSyncClient } from "../../index.js";
import { request } from "../../utils/request.js";
import { DocSyncError } from "../../utils/DocSyncError.js";
import { receiveDeletion } from "../serverInitiated/deleted.js";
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
    await store.saveRequest({
      docId,
      requestId: crypto.randomUUID(),
      status: "pending",
      ...(condition !== undefined && { condition }),
    });
    return "pending" as const;
  });
  if (status === "pending") {
    client["_bcHelper"]?.broadcast({ type: "DELETION_CHANGED", docId });
    sendDeletion(client, docId);
    client["_events"].emit("deletionRequested", { docId });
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
  const socket = client["_socket"];
  if (
    record?.status !== "pending" ||
    !socket.connected ||
    generation !== client["_connectionGeneration"]
  )
    return;
  const { requestId, condition } = record;
  // Release the cross-tab lock immediately if this connection dies, even
  // when the acknowledgement callback never runs.
  let off: (() => void) | undefined;
  const disconnected = new Promise<undefined>((resolve) => {
    off = client.on("disconnect", () => resolve(undefined));
  });
  const response = await Promise.race([
    request(socket, "delete-doc", {
      docId,
      requestId,
      ...(condition !== undefined && { condition }),
    }),
    disconnected,
  ])
    .finally(() => off?.())
    .catch((cause: unknown) => {
      throw new DocSyncError("NetworkError", "Deletion acknowledgement lost", {
        cause,
      });
    });
  if (!response || generation !== client["_connectionGeneration"]) return;
  if (response.status === "deleted") {
    await receiveDeletion(client, docId);
    return;
  }
  if (response.status !== "denied")
    throw new DocSyncError("DatabaseError", "Server did not confirm deletion");
  const denied = await provider.transaction("readwrite", async (ctx) => {
    const store = ctx.deletion;
    const current = await store?.get(docId);
    if (
      !store ||
      current?.status !== "pending" ||
      current.requestId !== requestId
    )
      return false;
    await store.saveRequest({ ...current, status: "denied" });
    return true;
  });
  if (denied) {
    client["_bcHelper"]?.broadcast({ type: "DELETION_CHANGED", docId });
    void handleSync(client, docId);
    client["_events"].emit("deletionDenied", { docId });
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
      if (generation !== client["_connectionGeneration"]) return;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      client["_events"].emit("deletionError", { docId, error });
    })
    .finally(() => {
      if (running.get(docId) === task) running.delete(docId);
    });
  running.set(docId, task);
}

/** Broadcasts are hints. Only the account's store can establish the result. */
export async function refreshDeletion<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>, docId: string) {
  const status = await client
    .getDeletionStatus({ docId })
    .catch((cause: unknown) => {
      const error = new DocSyncError(
        "DatabaseError",
        "Cannot read deletion status",
        { cause },
      );
      client["_events"].emit("deletionError", { docId, error });
    });
  if (status === "deleted") await receiveDeletion(client, docId);
  if (status === "pending") {
    sendDeletion(client, docId);
    client["_events"].emit("deletionRequested", { docId });
  }
  if (status === "denied") {
    void handleSync(client, docId);
    client["_events"].emit("deletionDenied", { docId });
  }
}

export async function resumeDeletions<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>) {
  try {
    const { provider } = await client["_localPromise"];
    const pending = await provider.transaction("readonly", async (ctx) =>
      ctx.deletion?.listPending(),
    );
    for (const docId of pending ?? []) sendDeletion(client, docId);
  } catch (cause) {
    const error = new DocSyncError(
      "DatabaseError",
      "Cannot read pending deletions",
      { cause },
    );
    client["_events"].emit("deletionError", { error });
  }
}
