import type { ServerConnectionSocket } from "../types.js";
import type { DocSyncServer } from "../index.js";
import { applyPresenceUpdate } from "../utils/applyPresenceUpdate.js";
import { broadcastCollaborationState } from "../utils/broadcastCollaborationState.js";

export function handleDisconnect<TContext = unknown>({
  server,
  socket,
  userId,
  deviceId,
  clientId,
}: {
  server: DocSyncServer<TContext>;
  socket: ServerConnectionSocket<TContext>;
  userId: string;
  deviceId: string;
  clientId: string;
}): void {
  socket.on("disconnect", (reason) => {
    const socketToDocsMap = server["_socketToDocsMap"];
    const presenceByDoc = server["_presenceByDoc"];
    const subscribedDocs = socketToDocsMap.get(socket.id);

    if (subscribedDocs) {
      for (const docId of subscribedDocs) {
        applyPresenceUpdate(presenceByDoc, socket, clientId, {
          docId,
          presence: null,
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

      socketToDocsMap.delete(socket.id);
    }

    server["_emit"](server["_clientDisconnectEventListeners"], {
      userId,
      deviceId,
      clientId,
      reason,
    });
  });
}
