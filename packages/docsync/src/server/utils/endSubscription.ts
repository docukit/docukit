import type { DocSyncServer } from "../index.js";
import type { ServerConnectionSocket } from "../types.js";
import { applyPresenceUpdate } from "./applyPresenceUpdate.js";
import { broadcastCollaborationState } from "./broadcastCollaborationState.js";

/** Stops pushing the batches of a document to a connection that got them. */
export async function endSubscription<
  TContext,
  D extends object,
  S extends object,
  O extends object,
>(
  server: DocSyncServer<TContext, D, S, O>,
  args: {
    socket: ServerConnectionSocket<TContext, S, O>;
    docId: string;
    reason: string;
    localTabsNotified?: boolean;
  },
) {
  const { socket, docId, reason, localTabsNotified } = args;
  const { userId, deviceId, clientId } = socket.data;
  await socket.leave(`doc:${docId}`);
  const socketToDocsMap = server["_socketToDocsMap"];
  const subscribedDocs = socketToDocsMap.get(socket.id);
  if (!subscribedDocs?.delete(docId)) return;
  if (!subscribedDocs.size) socketToDocsMap.delete(socket.id);

  applyPresenceUpdate(server["_presenceByDoc"], socket, clientId, {
    docId,
    presence: null,
    ...(localTabsNotified && { localTabsNotified }),
  });
  broadcastCollaborationState(server, docId);
  server["_emit"](server["_docUnsubscribeEventListeners"], {
    userId,
    deviceId,
    clientId,
    docId,
    reason,
  });
}
