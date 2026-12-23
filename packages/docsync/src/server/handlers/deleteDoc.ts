import type {
  DeleteDocRequest,
  DeleteDocResponse,
} from "../../shared/types.js";
import type { ServerConnectionSocket } from "../types.js";
import type { DocSyncServer } from "../index.js";

export type DeleteDocHandler = (
  payload: DeleteDocRequest,
  cb: (res: DeleteDocResponse) => void,
) => void | Promise<void>;

export const handleDeleteDoc = <
  TContext = unknown,
  D extends object = object,
  S extends object = object,
  O extends object = object,
>({
  server,
  socket,
  userId,
  context,
}: {
  server: DocSyncServer<TContext, D, S, O>;
  socket: ServerConnectionSocket<TContext, S, O>;
  userId: string;
  context: TContext;
}): void => {
  socket.on("delete-doc", async (req, cb) => {
    if (typeof cb !== "function") return;
    try {
      const { docId, requestId, condition } = req ?? {};
      if (
        typeof docId !== "string" ||
        !docId ||
        typeof requestId !== "string" ||
        !requestId ||
        (condition !== undefined && typeof condition !== "string")
      ) {
        cb({ status: "denied" });
        return;
      }
      // Pick the fields explicitly. The caller cannot supply an actor or origin.
      const intent = {
        requestId,
        ...(condition !== undefined && { condition }),
      };
      if (
        !(await server["_authorize"]?.({
          type: "delete-doc",
          req: { docId, ...intent },
          userId,
          context,
        }))
      ) {
        cb({ status: "denied" });
        return;
      }
      const status = await server["_deleteDoc"](docId, {
        source: "client",
        userId,
        ...intent,
      });
      cb({ status });
    } catch {
      cb({ status: "failed" });
    }
  });
};
