import type {
  ClientToServerEvents,
  DeletedSyncData,
  DocBinding,
  DocSyncEventName,
  MaybePromise,
  ServerToClientEvents,
  SerializedDocPayload,
  SyncRequest,
  SyncResponse,
} from "../shared/types.js";
import type { IncomingMessage } from "node:http";
import type { Server, Socket } from "socket.io";

// ============================================================================
// Server Events
// ============================================================================

/** Emitted when client successfully authenticates and connects */
export type ClientConnectEvent<TContext = unknown> = {
  userId: string;
  deviceId: string;
  clientId: string;
  context: TContext;
};

/**
 * Emitted when client disconnects.
 *
 * Also emitted when a connection attempt fails (e.g., authentication failure).
 * In that case, userId, deviceId, and clientId may not be available.
 */
export type ClientDisconnectEvent = {
  userId: string;
  deviceId: string;
  clientId: string;
  reason: string;
};

/** Emitted when a connected client subscribes to a document. */
export type DocSubscribeEvent = {
  userId: string;
  deviceId: string;
  clientId: string;
  docId: string;
};

/** Emitted when a connected client unsubscribes from a document. */
export type DocUnsubscribeEvent = {
  userId: string;
  deviceId: string;
  clientId: string;
  docId: string;
  reason: string;
};

/** Emitted once after sync request completes. */
export type SyncRequestEvent<O = unknown, S = unknown> = {
  userId: string;
  deviceId: string;
  clientId: string;
  status: "success" | "error";

  req: SyncRequest<S, O>;
  res?:
    | {
        deleted?: never;
        operations: O[];
        clock: number | null;
        serializedDoc: S | null;
      }
    | DeletedSyncData;

  durationMs?: number;
  devicesCount?: number;
  clientsCount?: number;

  error?: NonNullable<SyncResponse["error"]> & { stack: string | null };
};

export type ClientConnectEventListener<TContext = unknown> = (
  event: ClientConnectEvent<TContext>,
) => void;
export type ClientDisconnectEventListener = (
  event: ClientDisconnectEvent,
) => void;
export type DocSubscribeEventListener = (event: DocSubscribeEvent) => void;
export type DocUnsubscribeEventListener = (event: DocUnsubscribeEvent) => void;
export type SyncRequestEventListener<O = unknown, S = unknown> = (
  event: SyncRequestEvent<O, S>,
) => void;

export type AuthenticateInput = {
  /**
   * The real HTTP request used for the WebSocket handshake.
   *
   * Server apps can read cookies from `request.headers.cookie` without
   * exposing HttpOnly session secrets to browser JavaScript.
   */
  request: IncomingMessage;
  /**
   * Optional token sent by token-based clients.
   */
  token?: string;
};

export type AuthenticateResult<TContext = unknown> = {
  userId: string;
  context?: TContext;
};

// ============================================================================
// Server Config
// ============================================================================

/**
 * Server configuration with generic context type.
 *
 * @typeParam TContext - Application-defined context shape returned by authenticate
 *                       and passed to authorize. Defaults to empty object.
 */
export type ServerConfig<
  TContext,
  D extends object,
  S extends object,
  O extends object,
> = {
  docBinding: DocBinding<D, S, O>;
  port?: number;
  provider: ServerProvider<NoInfer<S>, NoInfer<O>>;

  authenticate(
    ev: AuthenticateInput,
  ): MaybePromise<AuthenticateResult<TContext> | undefined>;

  authorize?(ev: {
    type: DocSyncEventName;
    req: unknown;
    userId: string;
    context: TContext;
  }): MaybePromise<boolean>;
};

// ============================================================================
// Server Provider
// ============================================================================

/**
 * Context passed to server transaction callbacks.
 * All operations share the same underlying transaction.
 */
// prettier-ignore
export type ServerProviderContext<S extends object, O extends object> = {
  /** No snapshot may still mean a live log. Only a tombstone is terminal. */
  getSerializedDoc(arg: { docId: string }): Promise<
    | { serializedDoc: S; clock: number; deleted?: false }
    | { deleted: true }
    | undefined
  >;
  getOperations(arg: { docId: string; clock: number }): Promise<O[][]>;
  /** Remove the oldest batches after compaction. */
  deleteOperations(arg: { docId: string; count: number }): Promise<void>;
  saveOperations(arg: { docId: string; operations: O[] }): Promise<number>;
  saveSerializedDoc(arg: SerializedDocPayload<S>): Promise<void>;
};

/**
 * Storage provider for the server.
 * All operations must be performed within a transaction.
 *
 * Sync and compaction each work on one document. `readwrite` transactions
 * on the same document must run one at a time, from their start until they
 * commit. DocSync reads the snapshot and the log and then rewrites both, so an
 * interleaved write could be lost without an error. An isolation level alone
 * is not enough: in a database, a write can take a lower clock and commit
 * after a higher one was already read.
 */
export type ServerProvider<S extends object, O extends object> = {
  /**
   * Set to false to deny all deletions. Otherwise lock the batch against sync,
   * compaction and other deletions, check your app's rules and run the callback
   * once inside that transaction. Roll back on error. Resolve only after commit.
   */
  deletionTransaction:
    | false
    | (<T>(
        request: { userId: string; docIds: readonly string[] },
        callback: (ctx: {
          /** Include authorized retries. Both methods act only on these IDs. */
          allowedDocIds: readonly string[];
          /** Other docs updated in this transaction that subscribers should sync. */
          changedDocIds?: readonly string[];
          /** Replace snapshots with markers and return the IDs confirmed deleted by storage. */
          deleteSerializedDocs(): Promise<readonly string[]>;
          /** Remove all batches for the allowed documents. */
          deleteOperations(): Promise<void>;
        }) => Promise<T>,
      ) => Promise<T>);
  transaction<T>(
    options: { mode: "readonly" | "readwrite"; docId: string },
    callback: (ctx: ServerProviderContext<S, O>) => Promise<T>,
  ): Promise<T>;
};

// ============================================================================
// Socket (server)
// ============================================================================

export type AuthenticatedSocketData<TContext = unknown> = {
  userId: string;
  deviceId: string;
  /** Both tabs must support local presence before the server skips a relay. */
  supportsLocalPresence: boolean;
  /** Client-generated id for presence (set from auth or socket.id in connection flow) */
  clientId: string;
  context: TContext;
};

export type ServerSocket<
  TContext = unknown,
  S extends object = object,
  O extends object = object,
> = Server<
  ClientToServerEvents<S, O>,
  ServerToClientEvents,
  Record<string, never>,
  AuthenticatedSocketData<TContext>
>;

/** Per-connection socket on the server (has .id, .join, .emit, .on, etc.). */
export type ServerConnectionSocket<
  TContext = unknown,
  S extends object = object,
  O extends object = object,
> = Socket<
  ClientToServerEvents<S, O>,
  ServerToClientEvents,
  Record<string, never>,
  AuthenticatedSocketData<TContext>
>;
