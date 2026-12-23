import type {
  ClientToServerEvents,
  DeleteDocRequest,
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

export type DocData<D> = { doc: D; docId: string };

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

export type DeletionRecord =
  | { status: "deleted" }
  | (DeleteDocRequest & { status: "pending" | "denied" });

/** A batch of operations as stored, identified by the id the store assigned. */
export type OperationsBatch<O extends object> = { id: number; operations: O[] };

/**
 * Context passed to client transaction callbacks.
 * All operations share the same underlying transaction.
 */
export type ClientProviderContext<S extends object, O extends object> = {
  /** All methods participate in the same transaction as snapshots and batches. */
  deletion?: {
    get(docId: string): Promise<DeletionRecord | undefined>;
    listPending(): Promise<string[]>;
    saveRequest(
      record: DeleteDocRequest & { status: "pending" | "denied" },
    ): Promise<void>;
    markDeleted(docId: string): Promise<void>;
    saveRecovery(docId: string, serializedDoc: S): Promise<void>;
    readRecovery(docId: string): Promise<S[]>;
    discardRecovery(docId: string): Promise<void>;
  };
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
  saveSerializedDoc(arg: SerializedDocPayload<S>): Promise<void>;
  /**
   * Read stored document clocks without loading document contents.
   * Optional for providers that cannot read clocks separately. Omitting
   * `docIds` lists all stored documents; missing documents are left out.
   */
  listClocks?(arg?: {
    docIds?: string[];
  }): Promise<Array<{ docId: string; clock: number }>>;
};

/**
 * Storage provider for the client.
 * All operations must be performed within a transaction.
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
  ServerToClientEvents,
  ClientToServerEvents<S, O>
>;
