import { Server } from "socket.io";
import type {
  ClientToServerEvents,
  DocBinding,
  Presence,
  ServerToClientEvents,
} from "../shared/types.js";
import type {
  AuthenticatedSocketData,
  ClientConnectEventListener,
  ClientDisconnectEventListener,
  DocSubscribeEventListener,
  DocUnsubscribeEventListener,
  ServerConfig,
  ServerProvider,
  ServerSocket,
  SyncRequestEventListener,
} from "./types.js";
import { handleDisconnect } from "./handlers/disconnect.js";
import { handlePresence } from "./handlers/presence.js";
import { handleSync } from "./handlers/sync.js";
import { handleUnsubscribeDoc } from "./handlers/unsubscribe.js";
import { startupLog } from "./utils/startupLog.js";
import { VERSION, VERSION_MISMATCH } from "../shared/version.js";
import { localPresenceRoom } from "./utils/applyPresenceUpdate.js";

// TODO: valibot schema
type HandshakeAuth = {
  token?: unknown;
  deviceId?: unknown;
  clientId?: unknown;
  claimedUserId?: unknown;
  version?: unknown;
  supportsLocalPresence?: unknown;
};
const isHandshakeAuth = (value: unknown): value is HandshakeAuth =>
  typeof value === "object" && value !== null;

export class DocSyncServer<
  TContext = unknown,
  D extends object = object,
  S extends object = object,
  O extends object = object,
> {
  private _io: ServerSocket<TContext, S, O>;
  private _docBinding: DocBinding<D, S, O>;
  private _provider: ServerProvider<S, O>;
  private _authenticate: ServerConfig<TContext, D, S, O>["authenticate"];
  private _authorize?: ServerConfig<TContext, D, S, O>["authorize"];
  // Track presence state per document: docId -> Record<clientId, presence data>
  private _presenceByDoc = new Map<string, Presence>();
  /**
   * The documents each socket subscribed to, with the clock of the last batch
   * it was sent. A batch is only pushed to a socket that has the one before.
   */
  private _socketToDocsMap = new Map<string, Map<string, number>>();
  /** The last task queued per document; see `_inDocOrder`. */
  private _docQueues = new Map<string, Promise<void>>();
  // Share the count across writers. The adapter drops the room when its last
  // member leaves, so inactive documents retain no server state.
  private _pendingByRoom = new WeakMap<
    Set<string>,
    {
      clock: number;
      snapshotClock: number;
      count: number;
      /** Pending operation count at which to retry a failed compaction. */
      retryAt: number | undefined;
    }
  >();

  // Event listeners (observers); distinct from socket request/response handlers
  // ClientConnectEventListener and SyncRequestEventListener use default (unknown) to allow covariance
  private _clientConnectEventListeners = new Set<ClientConnectEventListener>();
  private _clientDisconnectEventListeners =
    new Set<ClientDisconnectEventListener>();
  private _docSubscribeEventListeners = new Set<DocSubscribeEventListener>();
  private _docUnsubscribeEventListeners =
    new Set<DocUnsubscribeEventListener>();
  private _syncRequestEventListeners = new Set<SyncRequestEventListener>();

  constructor(config: ServerConfig<TContext, D, S, O>) {
    const port = config.port ?? 8080;

    this._io = new Server<
      ClientToServerEvents<S, O>,
      ServerToClientEvents<O>,
      Record<string, never>,
      AuthenticatedSocketData<TContext>
    >(port, {
      cors: { origin: "*" },
      // Performance: Only WebSocket transport, no polling
      transports: ["websocket"],
    });
    console.log(startupLog(port));

    this._docBinding = config.docBinding;
    this._provider = config.provider;
    this._authenticate = config.authenticate.bind(config);
    this._authorize = config.authorize?.bind(config);
    this._setupSocketServer();
  }

  private _setupSocketServer() {
    // Middleware: authenticate before allowing connection
    this._io.use((socket, next) => {
      const handshakeAuth: unknown = socket.handshake.auth;
      if (!isHandshakeAuth(handshakeAuth)) {
        next(new Error("Authentication required"));
        return;
      }

      const {
        token,
        deviceId,
        clientId,
        claimedUserId,
        version,
        supportsLocalPresence,
      } = handshakeAuth;
      // Before authentication: a client of another version (0.4.x sends none)
      // would store data of another format, which breaks the doc for everyone.
      if (version !== VERSION) {
        next(new Error(VERSION_MISMATCH));
        return;
      }

      if (token !== undefined && typeof token !== "string") {
        next(new Error("Authentication failed: invalid token"));
        return;
      }

      const hasClaimedUserId =
        claimedUserId !== null && claimedUserId !== undefined;
      if (hasClaimedUserId && typeof claimedUserId !== "string") {
        next(new Error("Authentication failed: invalid claimed user ID"));
        return;
      }

      if (!deviceId || typeof deviceId !== "string") {
        next(new Error("Device ID required"));
        return;
      }

      // TODO: should I check that no one is using an already taken ID, presumably intentionally?
      if (!clientId || typeof clientId !== "string" || clientId.length === 0) {
        next(new Error("Client ID required"));
        return;
      }

      const authenticateInput = {
        request: socket.request,
        ...(token === undefined ? {} : { token }),
      };

      Promise.resolve(this._authenticate(authenticateInput))
        .then((authResult) => {
          if (!authResult) {
            next(new Error("Authentication failed: invalid credentials"));
            return;
          }

          if (hasClaimedUserId && authResult.userId !== claimedUserId) {
            next(new Error("Authentication failed: claimed user ID mismatch"));
            return;
          }

          // Attach authenticated context to socket data
          socket.data = {
            userId: authResult.userId,
            deviceId,
            supportsLocalPresence: supportsLocalPresence === true,
            clientId,
            context: authResult.context ?? ({} as TContext),
          } satisfies AuthenticatedSocketData<TContext>;

          next();
        })
        .catch((err: unknown) => {
          next(new Error(`Authentication error: ${String(err)}`));
        });
    });

    // Handle connection errors (auth failures)
    this._io.engine.on(
      "connection_error",
      (err: { req: { _query?: { deviceId?: string } }; message: string }) => {
        // Try to extract deviceId from the failed connection request
        const deviceId = err.req._query?.deviceId ?? "unknown";
        this._emit(this._clientDisconnectEventListeners, {
          userId: "unknown",
          deviceId,
          clientId: "unknown",
          reason: `Authentication failed: ${err.message}`,
        });
      },
    );

    this._io.on("connection", (socket) => {
      const { userId, deviceId, clientId, context } = socket.data;
      if (socket.data.supportsLocalPresence) {
        void socket.join(localPresenceRoom(socket.data));
      }

      socket.emit("identity", { userId });

      // Emit client connect event
      this._emit(this._clientConnectEventListeners, {
        userId,
        deviceId,
        clientId,
        context,
      });

      const server = this;
      handleDisconnect({ server, socket, userId, deviceId, clientId });
      // prettier-ignore
      handleSync({ server, socket, userId, deviceId, clientId, context });
      handleUnsubscribeDoc({ server, socket });
      handlePresence({ server, socket, userId, clientId, context });
    });
  }

  /** Delete one batch under the application's policy, then notify subscribers. */
  async deleteDocs({
    docIds,
    userId,
  }: {
    docIds: readonly string[];
    userId: string;
  }) {
    if (!Array.isArray(docIds))
      throw new TypeError("Expected an array of document IDs");
    const requested = new Set<string>(docIds);
    const ids = [...requested];
    if (ids.some((id) => typeof id !== "string" || !id))
      throw new TypeError("Invalid document IDs");
    if (!ids.length || typeof userId !== "string" || !userId)
      return { deleted: [], denied: ids };

    const result = await this._provider.transaction(
      { mode: "readwrite", docIds: ids },
      async (ctx) => {
        const { allowed, changed } = await ctx.prepareDeletion({
          userId,
          docIds: ids,
        });
        const docIds = [...new Set(allowed)];
        if (docIds.some((id) => !requested.has(id)))
          throw new Error("Unexpected document ID");
        for (const docId of docIds) {
          await ctx.deleteSerializedDoc({ docId });
          const stored = await ctx.getSerializedDoc({ docId });
          if (!stored?.deleted) throw new Error("Deletion was not recorded");
          await ctx.deleteOperations({ docId, count: "all" });
        }
        return { allowed: new Set(docIds), changed: new Set(changed) };
      },
    );

    // Nothing leaves the server before commit. Retries repair missed messages.
    const { allowed, changed } = result;
    const deleted = ids.filter((id) => allowed.has(id));
    for (const id of deleted) this._notifyDeleted(id);
    for (const docId of changed) {
      if (!allowed.has(docId))
        this._io.to(`doc:${docId}`).emit("dirty", { docId });
    }
    return { deleted, denied: ids.filter((id) => !allowed.has(id)) };
  }

  private _notifyDeleted(docId: string) {
    const room = `doc:${docId}`;
    this._io.to(room).emit("doc-deleted", { docId });
    const subscribers = [];
    for (const id of this._io.sockets.adapter.rooms.get(room) ?? []) {
      const data = this._io.sockets.sockets.get(id)?.data;
      const docs = this._socketToDocsMap.get(id);
      if (docs?.delete(docId) && data) subscribers.push(data);
      if (!docs?.size) this._socketToDocsMap.delete(id);
    }
    this._io.in(room).socketsLeave(room);
    this._presenceByDoc.delete(docId);
    for (const { userId, deviceId, clientId } of subscribers) {
      this._emit(this._docUnsubscribeEventListeners, {
        userId,
        deviceId,
        clientId,
        docId,
        reason: "doc-deleted",
      });
    }
  }

  /**
   * Close the server and all connections.
   */
  async close(): Promise<void> {
    await this._io.close();
  }

  /**
   * Runs `task` once every task queued earlier for `docId` has finished.
   *
   * Syncs and unsubscribes of a document go through here in the order they
   * arrive. A batch is saved and pushed to every subscriber before the next
   * one is saved, so each connection receives the batches of a document in
   * the order of their clocks, and a subscription takes either a batch in its
   * response or as a push, never both and never neither.
   */
  private _inDocOrder<T>(docId: string, task: () => Promise<T>) {
    const previous = this._docQueues.get(docId) ?? Promise.resolve();
    const result = previous.then(task);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this._docQueues.set(docId, settled);
    void settled.then(() => {
      if (this._docQueues.get(docId) === settled) this._docQueues.delete(docId);
    });
    return result;
  }

  // ============================================================================
  // Event Registration Methods
  // ============================================================================

  /**
   * Register a listener for client connection events.
   * @returns Unsubscribe function
   */
  onClientConnect(listener: ClientConnectEventListener<TContext>): () => void {
    this._clientConnectEventListeners.add(
      listener as ClientConnectEventListener,
    );
    return () => {
      this._clientConnectEventListeners.delete(
        listener as ClientConnectEventListener,
      );
    };
  }

  /**
   * Register a listener for client disconnection events.
   * @returns Unsubscribe function
   */
  onClientDisconnect(listener: ClientDisconnectEventListener): () => void {
    this._clientDisconnectEventListeners.add(listener);
    return () => {
      this._clientDisconnectEventListeners.delete(listener);
    };
  }

  /**
   * Register a listener for document subscription events.
   * @returns Unsubscribe function
   */
  onDocSubscribe(listener: DocSubscribeEventListener): () => void {
    this._docSubscribeEventListeners.add(listener);
    return () => {
      this._docSubscribeEventListeners.delete(listener);
    };
  }

  /**
   * Register a listener for document unsubscription events.
   * @returns Unsubscribe function
   */
  onDocUnsubscribe(listener: DocUnsubscribeEventListener): () => void {
    this._docUnsubscribeEventListeners.add(listener);
    return () => {
      this._docUnsubscribeEventListeners.delete(listener);
    };
  }

  /**
   * Register a listener for sync request events.
   * @returns Unsubscribe function
   */
  onSyncRequest(listener: SyncRequestEventListener<O, S>): () => void {
    this._syncRequestEventListeners.add(listener as SyncRequestEventListener);
    return () => {
      this._syncRequestEventListeners.delete(
        listener as SyncRequestEventListener,
      );
    };
  }

  // ============================================================================
  // Event Emitters (private methods)
  // ============================================================================

  protected _emit<T>(listeners: Set<(event: T) => void>, event: T) {
    for (const listener of listeners) {
      // Observers must not turn a committed write into a retryable error.
      try {
        listener(event);
      } catch (error) {
        console.error("DocSync observer failed", error);
      }
    }
  }
}
