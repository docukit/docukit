import type { DocSyncClient } from "../../index.js";
import { DocSyncError } from "../../utils/DocSyncError.js";
import { pauseQueries } from "../../utils/pauseQueries.js";
import { clearAllSyncRetries } from "../../utils/syncRetry.js";
import { VERSION_MISMATCH } from "../../../shared/version.js";

/** Tells the other tabs this client is gone from every document it had open. */
function broadcastPresenceLeft<
  D extends object,
  S extends object,
  O extends object,
>(client: DocSyncClient<D, S, O>): void {
  for (const docId of client["_docsCache"].keys()) {
    client["_bcHelper"]?.broadcast({
      type: "PRESENCE",
      docId,
      presence: { [client["_clientId"]]: null },
    });
  }
}

export function handleDisconnect<
  D extends object = object,
  S extends object = object,
  O extends object = object,
>({ client }: { client: DocSyncClient<D, S, O> }): void {
  client["_socket"].on("disconnect", (reason) => {
    delete client["_connectionAttempt"];
    // In-flight syncs belong to the connection that just dropped. Moving the
    // generation on makes their late acks fall silent, and clearing the queue
    // lets the reconnect start fresh attempts without waiting for them.
    client["_connectionGeneration"] += 1;
    client["_syncQueue"].clear();
    client["_deleteRequests"].clear();
    client["_collabDocIds"].clear();
    clearAllSyncRetries(client);
    for (const state of client["_presenceDebounceState"].values()) {
      clearTimeout(state.timeout);
      delete state.timeout;
    }
    // A manual disconnect is not a failure, so it pauses without an error.
    const connectionError =
      !client["_socket"].active && reason !== "io client disconnect"
        ? new DocSyncError(
            "ConnectionError",
            `The server disconnected the DocSync client (${reason})`,
          )
        : undefined;
    // Pausing notifies query listeners, and a listener that throws must not
    // strand the rest of the teardown: without the broadcast the other tabs
    // keep rendering this client's presence forever, and without the event the
    // application never learns it went offline. Run both, then let the
    // listener failure keep propagating.
    try {
      pauseQueries(client, connectionError);
    } finally {
      broadcastPresenceLeft(client);
      client["_events"].emit("disconnect", { reason });
    }
  });
  client["_socket"].on("connect_error", (err) => {
    delete client["_connectionAttempt"];
    const connectionError = client["_socket"].active
      ? undefined
      : new DocSyncError("ConnectionError", err.message, { cause: err });
    try {
      pauseQueries(client, connectionError);
    } finally {
      client["_events"].emit("disconnect", { reason: err.message });
      // A rejection from the server's middleware is final, so Socket.IO does
      // not retry it: the client stays offline until the app reloads.
      if (err.message === VERSION_MISMATCH)
        client["_events"].emit("versionMismatch");
    }
  });
}
