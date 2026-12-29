import type {
  UnsubscribeDocRequest,
  UnsubscribeDocResponse,
} from "../../shared/types.js";
import type { ServerConnectionSocket } from "../types.js";
import type { DocSyncServer } from "../index.js";
import { applyPresenceUpdate } from "../utils/applyPresenceUpdate.js";
import { broadcastCollaborationState } from "../utils/broadcastCollaborationState.js";

export type UnsubscribeDocHandler = (
  payload: UnsubscribeDocRequest,
  cb: (res: UnsubscribeDocResponse) => void,
) => void | Promise<void>;

export function handleUnsubscribeDoc<
  TContext = unknown,
  D extends object = object,
  S extends object = object,
  O extends object = object,
>({
  server,
  socket,
  userId,
  deviceId,
  clientId,
}: {
  server: DocSyncServer<TContext, D, S, O>;
  socket: ServerConnectionSocket<TContext, S, O>;
  userId: string;
  deviceId: string;
  clientId: string;
}): void {
  const socketToDocsMap = server["_socketToDocsMap"];
  const presenceByDoc = server["_presenceByDoc"];

  socket.on(
    "unsubscribe-doc",
    async (
      { docId }: UnsubscribeDocRequest,
      cb: (res: UnsubscribeDocResponse) => void,
    ): Promise<void> => {
      const room = `doc:${docId}`;
      // Its first sync is still running: leaving the room now keeps that sync
      // from ever counting this socket as a subscriber.
      if (!socketToDocsMap.get(socket.id)?.has(docId)) void socket.leave(room);

      // The rest goes in the document's order: the syncs this connection sent
      // before still need the subscription, and a later one opens it again.
      await server["_inDocOrder"](docId, async () => {
        await socket.leave(room);

        const subscribedDocs = socketToDocsMap.get(socket.id);
        if (!subscribedDocs?.delete(docId)) {
          cb({ success: true });
          return;
        }
        if (!subscribedDocs.size) socketToDocsMap.delete(socket.id);

        applyPresenceUpdate(presenceByDoc, socket, clientId, {
          docId,
          presence: null,
          localTabsNotified: true,
        });
        broadcastCollaborationState(server, docId);

        server["_emit"](server["_docUnsubscribeEventListeners"], {
          userId,
          deviceId,
          clientId,
          docId,
          reason: "unsubscribe-doc",
        });

        cb({ success: true });
      });
    },
  );
}
