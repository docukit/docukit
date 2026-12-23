import type { DocConfig, JsonDoc, Operations } from "@docukit/docnode";
import type {
  ClientToServerEvents,
  DocSyncEventName,
  MaybePromise,
  ServerToClientEvents,
  SerializedDocPayload,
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
export type SyncRequestEvent = {
  userId: string;
  deviceId: string;
  clientId: string;
  status: "success" | "error";

  req: {
    type: string;
    docId: string;
    operations: Operations[];
    serializedDoc: JsonDoc | null;
    clock: number;
  };

  res?: {
    operations: Operations[];
    clock: number | null;
    serializedDoc: JsonDoc | null;
  };

  durationMs?: number;
  devicesCount?: number;
  clientsCount?: number;

  error?: {
    type: "AuthorizationError" | "DatabaseError" | "ValidationError";
    message: string;
    stack: string | null;
  };
};

export type ClientConnectEventListener<TContext = unknown> = (
  event: ClientConnectEvent<TContext>,
) => void;
export type ClientDisconnectEventListener = (
  event: ClientDisconnectEvent,
) => void;
export type DocSubscribeEventListener = (event: DocSubscribeEvent) => void;
export type DocUnsubscribeEventListener = (event: DocUnsubscribeEvent) => void;
export type SyncRequestEventListener = (event: SyncRequestEvent) => void;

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
export type ServerConfig<TContext> = {
  /** The config of each document type that the server syncs. */
  docConfigs: DocConfig[];
  port?: number;
  provider: ServerProvider;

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
export type ServerProviderContext = {
  getSerializedDoc(arg: { docId: string }): Promise<{ serializedDoc: JsonDoc; clock: number } | undefined>;
  getOperations(arg: { docId: string; clock: number }): Promise<Operations[][]>;
  deleteOperations(arg: { docId: string; count: number }): Promise<void>;
  saveOperations(arg: { docId: string; operations: Operations[] }): Promise<number>;
  saveSerializedDoc(arg: SerializedDocPayload): Promise<void>;
};

/**
 * Storage provider for the server.
 * All operations must be performed within a transaction.
 *
 * Each transaction works on one document, `docId`. `readwrite` transactions
 * on the same document must run one at a time, from their start until they
 * commit. DocSync reads the snapshot and the log and then rewrites both, so an
 * interleaved write could be lost without an error. An isolation level alone
 * is not enough: in a database, a write can take a lower clock and commit
 * after a higher one was already read.
 */
export type ServerProvider = {
  transaction<T>(
    options: { mode: "readonly" | "readwrite"; docId: string },
    callback: (ctx: ServerProviderContext) => Promise<T>,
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

export type ServerSocket<TContext = unknown> = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  AuthenticatedSocketData<TContext>
>;

/** Per-connection socket on the server (has .id, .join, .emit, .on, etc.). */
export type ServerConnectionSocket<TContext = unknown> = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  AuthenticatedSocketData<TContext>
>;
