import type {
  UnsubscribeDocRequest,
  UnsubscribeDocResponse,
} from "../../shared/types.js";
import type { ServerConnectionSocket } from "../types.js";
import type { DocSyncServer } from "../index.js";
import { endSubscription } from "../utils/endSubscription.js";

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
}: {
  server: DocSyncServer<TContext, D, S, O>;
  socket: ServerConnectionSocket<TContext, S, O>;
}): void {
  const socketToDocsMap = server["_socketToDocsMap"];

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
        await endSubscription(server, {
          socket,
          docId,
          reason: "unsubscribe-doc",
          localTabsNotified: true,
        });
        cb({ success: true });
      });
    },
  );
}
