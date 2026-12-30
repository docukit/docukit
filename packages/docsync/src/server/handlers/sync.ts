import type { SyncRequest, SyncResponse } from "../../shared/types.js";
import type { ServerConnectionSocket } from "../types.js";
import type { DocSyncServer } from "../index.js";
import { broadcastCollaborationState } from "../utils/broadcastCollaborationState.js";
import { presenceOnJoin } from "../utils/applyPresenceUpdate.js";
import { endSubscription } from "../utils/endSubscription.js";

const OPERATION_THRESHOLD = 100;

const countOperations = (batches: readonly unknown[][]) =>
  batches.reduce((count, batch) => count + batch.length, 0);

export type SyncHandler<S = unknown, O = unknown> = (
  payload: SyncRequest<S, O>,
  cb: (res: SyncResponse<S, O>) => void,
) => void | Promise<void>;

export function handleSync<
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
  context,
}: {
  server: DocSyncServer<TContext, D, S, O>;
  socket: ServerConnectionSocket<TContext, S, O>;
  userId: string;
  deviceId: string;
  clientId: string;
  context: TContext;
}): void {
  const sync = async (
    req: SyncRequest<S, O>,
    cb: (res: SyncResponse<S, O>) => void,
  ) => {
    const { docId, operations } = req;
    const startTime = Date.now();

    const fail = (
      error: NonNullable<SyncResponse["error"]>,
      cause?: unknown,
    ) => {
      server["_emit"](server["_syncRequestEventListeners"], {
        userId,
        deviceId,
        clientId,
        status: "error",
        req,
        error: {
          ...error,
          stack: cause instanceof Error ? (cause.stack ?? null) : null,
        },
        durationMs: Date.now() - startTime,
      });
      cb({ error });
    };
    if (typeof docId !== "string" || !docId)
      return fail({ type: "ValidationError", message: "Invalid document ID" });

    try {
      const authorized = server["_authorize"]
        ? await server["_authorize"]({ type: "sync", req, userId, context })
        : true;
      if (!authorized)
        return fail({ type: "AuthorizationError", message: "Access denied" });

      // The connection closed while this sync waited (behind other syncs of the
      // document, or for `_authorize`): nobody would get the answer or the
      // pushes, and the client sends these operations again when it reconnects.
      if (socket.disconnected) return;

      const io = server["_io"];
      const provider = server["_provider"];
      const socketToDocsMap = server["_socketToDocsMap"];
      const presenceByDoc = server["_presenceByDoc"];

      // Only a subscription says where the client's copy is. Without one the
      // server cannot tell what the client lacks, so it saves nothing.
      const sentClock = socketToDocsMap.get(socket.id)?.get(docId);
      if (req.clock === undefined && sentClock === undefined)
        return fail({
          type: "ValidationError",
          message: `Not subscribed to document ${docId}`,
        });

      // Join before the read so a concurrent deletion reaches this socket.
      // Admit presence only after sync has verified the document is live.
      const room = `doc:${docId}`;
      if (!socket.rooms.has(room)) await socket.join(room);

      const docRoom = io.sockets.adapter.rooms.get(room);
      const pendingByRoom = server["_pendingByRoom"];
      const known = docRoom && pendingByRoom.get(docRoom);
      // A log alone cannot be compacted. The next subscription checks for
      // a snapshot again and counts the edits after it.
      const pendingAfter = (
        clock: number,
        snapshotClock: number | undefined,
        count: number,
      ) => {
        if (snapshotClock === undefined) return;
        return {
          clock,
          snapshotClock,
          count,
          retryAt:
            known?.snapshotClock === snapshotClock ? known.retryAt : undefined,
        };
      };
      const result = await provider.transaction(
        { mode: "readwrite", docIds: [docId] },
        async (ctx) => {
          if (req.clock === undefined) {
            // A subscribed client already has every batch up to `sentClock`,
            // so it only needs the clock of its own. Nothing here reads the
            // document, unless it is still at clock 0.
            if (await ctx.isDeleted({ docId })) return null;
            const current = await ctx.saveOperations({ docId, operations: [] });
            const isLost =
              current === 0 &&
              (await ctx.getSerializedDoc({ docId })) === undefined;
            // The server lost the doc, for example because it expired, or
            // someone saved a batch outside a sync: the client has to
            // subscribe again before anything of it is saved.
            const needsSerializedDoc = isLost || current !== sentClock;
            const clock = needsSerializedDoc
              ? current
              : await ctx.saveOperations({ docId, operations });
            return {
              operations: [],
              serializedDoc: null,
              clock,
              needsSerializedDoc,
              pending: needsSerializedDoc
                ? undefined
                : pendingAfter(
                    clock,
                    current === 0 ? 0 : known?.snapshotClock,
                    (known?.count ?? 0) + operations.length,
                  ),
            };
          }
          const { serializedDoc, clock } = req;
          const serverDoc = await ctx.getSerializedDoc({ docId });
          if (serverDoc?.deleted) return null;

          // The client already synced this doc (clock > 0), but the server
          // has nothing for it, for example because it expired. Ask for the
          // client's copy instead of saving operations with no doc under them.
          // A log without a snapshot is still the doc, so it is kept as is.
          if (
            serverDoc === undefined &&
            serializedDoc === null &&
            clock > 0 &&
            (await ctx.getOperations({ docId, clock: 0 })).length === 0
          ) {
            return {
              operations: [],
              serializedDoc: null,
              clock,
              needsSerializedDoc: true,
              pending: undefined,
            };
          }

          if (serverDoc === undefined && serializedDoc !== null) {
            await ctx.saveSerializedDoc({ docId, serializedDoc, clock });
          }

          // Clients send their doc while they are at clock 0, so a request at
          // clock 0 without one comes from a client with no local copy. Any
          // other client only needs the doc when it is behind the snapshot.
          const clientHasDoc = serializedDoc !== null || clock > 0;
          let responseSerializedDoc: S | null = null;
          let operationsClock = clock;
          if (
            serverDoc !== undefined &&
            (!clientHasDoc || serverDoc.clock > clock)
          ) {
            responseSerializedDoc = serverDoc.serializedDoc;
            operationsClock = serverDoc.clock;
          }

          const serverOps = await ctx.getOperations({
            docId,
            clock: operationsClock,
          });
          const missing = serverOps.flat();
          const newClock = await ctx.saveOperations({ docId, operations });
          const snapshotClock =
            serverDoc?.clock ?? (serializedDoc === null ? undefined : clock);
          // The response may omit a prefix the writer already has. Recover
          // its size once on a cold subscription, or after an outside write.
          // Clocks identify batches, never the number of operations in them.
          let count = missing.length + operations.length;
          if (snapshotClock !== undefined && operationsClock > snapshotClock) {
            // A nonempty append advances the document clock by exactly one
            // batch, even if the writer was missing several earlier batches.
            const previous = operations.length ? newClock - 1 : newClock;
            const cached =
              known?.snapshotClock === snapshotClock ? known : undefined;
            if (cached?.clock === previous)
              count = cached.count + operations.length;
            else if (cached?.clock === operationsClock) count += cached.count;
            else {
              count = countOperations(
                await ctx.getOperations({ docId, clock: snapshotClock }),
              );
            }
          }

          return {
            pending: pendingAfter(newClock, snapshotClock, count),
            operations: missing,
            serializedDoc: responseSerializedDoc,
            clock: newClock,
            needsSerializedDoc: false,
          };
        },
      );

      if (result === null) {
        await socket.leave(room);
        presenceByDoc.delete(docId);
        const docs = socketToDocsMap.get(socket.id);
        if (docs?.delete(docId)) {
          if (!docs.size) socketToDocsMap.delete(socket.id);
          server["_emit"](server["_docUnsubscribeEventListeners"], {
            userId,
            deviceId,
            clientId,
            docId,
            reason: "doc-deleted",
          });
        }
        const data = { docId, deleted: true } as const;
        cb({ data });
        server["_emit"](server["_syncRequestEventListeners"], {
          userId,
          deviceId,
          clientId,
          status: "success",
          req,
          res: data,
          durationMs: Date.now() - startTime,
        });
        return;
      }

      const { needsSerializedDoc, pending, ...res } = result;
      if (socket.rooms.has(room)) {
        let subscribedDocs = socketToDocsMap.get(socket.id);
        if (!subscribedDocs) {
          subscribedDocs = new Map();
          socketToDocsMap.set(socket.id, subscribedDocs);
        }
        const isNew = !subscribedDocs.has(docId);
        if (isNew || !needsSerializedDoc) subscribedDocs.set(docId, res.clock);
        if (isNew) {
          server["_emit"](server["_docSubscribeEventListeners"], {
            userId,
            deviceId,
            clientId,
            docId,
          });

          const presence = presenceOnJoin(io, socket, presenceByDoc.get(docId));
          if (presence) socket.emit("presence", { docId, presence });
          broadcastCollaborationState(server, docId);
        }
      }

      cb({
        data:
          req.clock === undefined && !needsSerializedDoc
            ? { clock: res.clock }
            : {
                docId,
                ...res,
                ...(needsSerializedDoc && { needsSerializedDoc: true }),
              },
      });

      const devicesInRoom = new Set<string>();
      const savedBatch = operations.length > 0 && !needsSerializedDoc;
      if (savedBatch && server["_authorize"])
        await endDeniedSubscriptions(docId);

      for (const socketId of docRoom ?? []) {
        const targetSocket = io.sockets.sockets.get(socketId);
        if (!targetSocket) continue;
        const target = targetSocket.data;
        devicesInRoom.add(target.deviceId);
        if (!savedBatch || targetSocket.id === socket.id) continue;
        const targetDocs = socketToDocsMap.get(socketId);
        const targetClock = targetDocs?.get(docId);
        if (targetClock === undefined) continue;
        // It lacks a batch saved outside a sync, so it would number this one
        // wrong: it subscribes again and gets both.
        if (targetClock !== res.clock - 1) {
          targetSocket.emit("dirty", { docId });
          continue;
        }
        targetDocs?.set(docId, res.clock);
        // It has these operations already, and only needs to know that the
        // batch took the next place in the order.
        if (sharesStorage(targetSocket)) {
          targetSocket.emit("operations", docId);
        } else {
          targetSocket.emit("operations", docId, operations);
        }
      }

      server["_emit"](server["_syncRequestEventListeners"], {
        userId,
        deviceId,
        clientId,
        status: "success",
        req,
        res,
        durationMs: Date.now() - startTime,
        clientsCount: docRoom?.size ?? 0,
        devicesCount: devicesInRoom.size,
      });

      if (needsSerializedDoc) return;
      let remaining = pending;
      if (
        pending &&
        pending.count >= (pending.retryAt ?? OPERATION_THRESHOLD)
      ) {
        try {
          remaining = await squash(docId);
        } catch {
          // Retry once on the next sync, even an empty one. Repeated failures
          // must not make every write replay the entire outstanding log.
          remaining = {
            ...pending,
            retryAt:
              pending.retryAt === undefined
                ? pending.count
                : pending.count + OPERATION_THRESHOLD,
          };
        }
      }
      if (docRoom) {
        if (remaining) pendingByRoom.set(docRoom, remaining);
        else pendingByRoom.delete(docRoom);
      }
    } catch (error) {
      return fail(
        {
          type: "DatabaseError",
          message: error instanceof Error ? error.message : String(error),
        },
        error,
      );
    }
  };

  /**
   * Whether the socket is a tab of the same device and user as this one, this
   * one included: they share a storage (one per user), so a batch of one is
   * already there for the others.
   */
  const sharesStorage = ({ data }: ServerConnectionSocket<TContext, S, O>) =>
    data.deviceId === deviceId && data.userId === userId;

  /**
   * A push hands over content, so its receivers are authorized before each
   * one, as if they asked for it: access can be revoked while they are
   * subscribed. The denied ones subscribe again, which tells them why.
   */
  const endDeniedSubscriptions = async (docId: string) => {
    const io = server["_io"];
    const subscriptions = server["_socketToDocsMap"];
    const check = async (target: ServerConnectionSocket<TContext, S, O>) => {
      const { userId, context } = target.data;
      const req: SyncRequest<S, O> = { docId, operations: [] };
      try {
        if (
          await server["_authorize"]?.({ type: "sync", req, userId, context })
        )
          return;
      } catch {
        // Not known to be allowed. Subscribing again reports the failure.
      }
      if (!subscriptions.get(target.id)?.has(docId)) return;
      await endSubscription(server, {
        socket: target,
        docId,
        reason: "access-denied",
      });
      target.emit("dirty", { docId });
    };
    const checks = [];
    for (const id of io.sockets.adapter.rooms.get(`doc:${docId}`) ?? []) {
      const target = io.sockets.sockets.get(id);
      if (!target || sharesStorage(target)) continue;
      if (subscriptions.get(id)?.has(docId)) checks.push(check(target));
    }
    await Promise.all(checks);
  };

  /**
   * Stay in the document queue after acknowledging the write. Later syncs
   * share the result. Other servers can still get the provider lock first.
   */
  const squash = async (docId: string) => {
    const provider = server["_provider"];
    const docBinding = server["_docBinding"];
    return provider.transaction(
      { mode: "readwrite", docIds: [docId] },
      async (ctx) => {
        const current = await ctx.getSerializedDoc({ docId });
        // Without a snapshot the log is the only copy of these edits.
        if (!current || current.deleted) return;
        const batches = await ctx.getOperations({
          docId,
          clock: current.clock,
        });
        const count = countOperations(batches);
        const clock = await ctx.saveOperations({ docId, operations: [] });
        if (count < OPERATION_THRESHOLD)
          return {
            clock,
            snapshotClock: current.clock,
            count,
            retryAt: undefined,
          };

        const doc = docBinding.deserialize(current.serializedDoc, docId);
        try {
          for (const batch of batches) {
            for (const operation of batch)
              docBinding.applyOperations(doc, operation);
          }
          await ctx.saveSerializedDoc({
            docId,
            serializedDoc: docBinding.serialize(doc),
            clock,
          });
          await ctx.deleteOperations({ docId, count: batches.length });
          return { clock, snapshotClock: clock, count: 0, retryAt: undefined };
        } finally {
          docBinding.dispose(doc);
        }
      },
    );
  };

  socket.on("sync", (req, cb) =>
    server["_inDocOrder"](req.docId, () => sync(req, cb)),
  );
}
