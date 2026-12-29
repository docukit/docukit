import type {
  ClientToServerEvents,
  DocBinding,
  MaybePromise,
  ServerToClientEvents,
  SerializedDocPayload,
} from "../shared/types.js";

// ============================================================================
// Query / Doc
// ============================================================================

export type FetchStatus = "fetching" | "paused" | "idle";

export type QueryResult<D, E = Error> =
  | { status: "pending"; fetchStatus: FetchStatus; data?: never; error?: never }
  | { status: "success"; fetchStatus: FetchStatus; data: D; error?: never }
  | {
      status: "error";
      fetchStatus: FetchStatus;
      data?: D | undefined;
      error: E;
    };

/**
 * Arguments for {@link DocSyncClient["getDocObserver"]}.
 */
export type GetDocArgs = {
  type: string;
  id: string;
  createIfMissing?: boolean;
};

/** A confirmed deletion replaces the local document, including any unsent edits. */
export type DocData<D> =
  | { docId: string; doc: D; deleted?: never }
  | { docId: string; deleted: true; doc?: never };

/**
 * Observable document query state. Read the current value with `getSnapshot`
 * and subscribe to later changes with `subscribe`.
 */
export type DocObserver<T> = {
  getSnapshot: () => QueryResult<T>;
  subscribe: (listener: () => void) => () => void;
};

// ============================================================================
// Client State & Config
// ============================================================================

export type DeferredState<T> = {
  timeout?: ReturnType<typeof setTimeout>;
  data: T;
};

export type Identity = { userId: string };

export type TokenClientAuthConfig = {
  /**
   * Token authentication mode.
   */
  mode: "token";

  /**
   * Server authentication token.
   *
   * - Passed verbatim to the server on connection.
   * - Validation is delegated to the server via `authenticate`.
   * - This library does not issue, refresh, rotate, or persist tokens.
   *
   * `getToken` is expected to be a cheap read from existing auth state, not a
   * network login flow.
   *
   * @example
   * ```ts
   * auth: {
   *   mode: "token",
   *   getToken: async () => authStore.accessToken,
   * }
   * ```
   */
  getToken: () => MaybePromise<string>;
};

export type RequestClientAuthConfig = {
  /**
   * Request authentication mode.
   *
   * Use this when the server authenticates from the WebSocket handshake
   * request. In browser apps, this is the recommended mode for existing
   * HttpOnly session cookies because JavaScript does not need to read the
   * session secret.
   */
  mode: "request";
};

export type ClientAuthConfig = TokenClientAuthConfig | RequestClientAuthConfig;

export type ClientConfig<
  D extends object = object,
  S extends object = object,
  O extends object = object,
> = {
  docBinding: DocBinding<D, S, O>;
  server: { url: string; auth: ClientAuthConfig };
  timing?: {
    /**
     * Maximum time to batch local operations while another user or device
     * is online in the same document. Presence updates for local tabs and
     * collaborators also use this timing.
     *
     * Recommended values are between 33ms (30 fps, used in Figma) and 100ms
     * (10 fps) for a collaborative experience.
     *
     * @default 50
     */
    collabMaxDebounce?: number;
    /**
     * Maximum time to batch local operations when no other user or device
     * is online in the same document.
     *
     * Recommended values are between 1s and 10s.
     *
     * @default 3000
     */
    singleClientMaxDebounce?: number;
  };
  local: {
    provider: (identity: Identity) => ClientProvider<NoInfer<S>, NoInfer<O>>;
  };
};

// ============================================================================
// Client Provider
// ============================================================================

/** A batch of operations as stored, identified by the id the store assigned. */
export type OperationsBatch<O extends object> = { id: number; operations: O[] };

/**
 * Operations the server saved, stored on top of the snapshot until they are
 * folded into it. `clock` is the server clock of the last batch they cover.
 */
export type ServerOperationsBatch<O extends object> = {
  clock: number;
  operations: O[];
};

/**
 * Context passed to client transaction callbacks.
 * All operations share the same underlying transaction.
 */
export type ClientProviderContext<S extends object, O extends object> = {
  /** Whether `deleteSerializedDoc` was called, without loading the document. */
  isDeleted(arg: { docId: string }): Promise<boolean>;
  getSerializedDoc(arg: {
    docId: string;
  }): Promise<{ serializedDoc: S; clock: number } | undefined>;
  /**
   * Pending batches in insertion order. Each carries the id the store assigned
   * it, so a sync can later acknowledge exactly the batches it sent: clients
   * in other tabs or workers share this store and append to it concurrently,
   * which makes a positional acknowledgement delete the wrong batch.
   */
  getOperations(arg: { docId: string }): Promise<OperationsBatch<O>[]>;
  /**
   * Deletes exactly these batches. An id must never be reused, even after its
   * batch was deleted: a sync acknowledges ids it read before a network round
   * trip, and by then a reused id would name a batch it never sent. Deleting
   * an id that is already gone must do nothing, because another client may
   * have acknowledged the same batch first.
   */
  deleteOperations(arg: { docId: string; ids: number[] }): Promise<void>;
  saveOperations(arg: { docId: string; operations: O[] }): Promise<void>;
  /**
   * Server batches stored after the snapshot, in clock order. DocSync appends
   * each batch the server sends here instead of rewriting the snapshot, and
   * folds them into it now and then.
   */
  getServerOperations(arg: {
    docId: string;
  }): Promise<ServerOperationsBatch<O>[]>;
  /**
   * How many server batches are stored and the clock of the last one, without
   * reading them.
   */
  countServerOperations(arg: {
    docId: string;
  }): Promise<{ count: number; lastClock: number | undefined }>;
  saveServerOperations(
    arg: { docId: string } & ServerOperationsBatch<O>,
  ): Promise<void>;
  /** Deletes the server batches up to `clock`, included. */
  deleteServerOperations(arg: { docId: string; clock: number }): Promise<void>;
  /**
   * The snapshot. Its `clock` is the server clock it was folded up to; server
   * batches stored after it can take the document further.
   */
  saveSerializedDoc(arg: SerializedDocPayload<S>): Promise<void>;
  /** Replace the document with a tombstone, even if it was never stored. */
  deleteSerializedDoc(arg: { docId: string }): Promise<void>;
  /**
   * Read stored document clocks without loading document contents: the clock
   * of the last stored server batch, or the snapshot's if there is none.
   * Optional for providers that cannot read clocks separately. Omitting
   * `docIds` lists all stored documents; missing documents are left out.
   */
  listClocks?(arg?: {
    docIds?: string[];
  }): Promise<Array<{ docId: string; clock: number }>>;
};

/**
 * Storage provider for the client.
 * Serialize readwrite transactions for the same document across tabs and
 * workers. DocSync checks for deletion and writes in the same transaction.
 */
export type ClientProvider<S extends object, O extends object> = {
  transaction<T>(
    mode: "readonly" | "readwrite",
    callback: (ctx: ClientProviderContext<S, O>) => Promise<T>,
  ): Promise<T>;
};

// ============================================================================
// Socket (client)
// ============================================================================

// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- type-only reference to socket.io-client
export type ClientSocket<S, O> = import("socket.io-client").Socket<
  ServerToClientEvents<O>,
  ClientToServerEvents<S, O>
>;
