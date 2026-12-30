import { io } from "socket.io-client";
import type {
  DocBinding,
  Presence,
  TransactionFlags,
} from "../shared/types.js";
import type {
  ClientConfig,
  ClientProvider,
  ClientSocket,
  DeferredState,
  DocData,
  DocObserver,
  GetDocArgs,
  Identity,
  QueryResult,
} from "./types.js";
import type { ClientEventMap, ClientEventName } from "./utils/events.js";
import { createClientEventEmitter } from "./utils/events.js";
import { handleConnect } from "./handlers/connection/connect.js";
import { handleDisconnect } from "./handlers/connection/disconnect.js";
import { handleCollaboration } from "./handlers/serverInitiated/collaboration.js";
import { handleOperations } from "./handlers/serverInitiated/operations.js";
import {
  receiveDeletion,
  invalidateDeletedDoc,
} from "./handlers/serverInitiated/deleted.js";
import { handleDirty } from "./handlers/serverInitiated/dirty.js";
import { handlePresence } from "./handlers/clientInitiated/presence.js";
import { handlePresence as handleServerPresence } from "./handlers/serverInitiated/presence.js";
import { handleSync } from "./handlers/clientInitiated/sync/sync.js";
import { handleUnsubscribe } from "./handlers/clientInitiated/unsubscribe.js";
import type { BCHelper } from "./utils/BCHelper.js";
import {
  dispatchAllDocQueriesConnected,
  dispatchAllDocQueriesDisconnected,
  dispatchLocalDocFound,
  dispatchLocalQueryError,
} from "./utils/dispatchDocQueryAction.js";
import {
  clearLocalIdentity as clearStoredLocalIdentity,
  readLocalMetadata,
} from "./utils/localIdentity.js";
import { setupDocChangeListener } from "./utils/setupDocChangeListener.js";
import { pauseQueries } from "./utils/pauseQueries.js";
import { setupLocalPromise } from "./utils/setupLocalPromise.js";
import { clearSyncRetry, type SyncRetryState } from "./utils/syncRetry.js";
import type { DocStream } from "./utils/docStream.js";
import { DocSyncError } from "./utils/DocSyncError.js";
import { deserializeStoredDoc, readStoredDoc } from "./utils/storedDoc.js";
import { VERSION } from "../shared/version.js";

// TODO: review this type!
type LocalResolved<S extends object, O extends object> = {
  provider: ClientProvider<S, O>;
  identity: Identity;
};

type LocalOpsBatchState<O extends object> = DeferredState<O[]> & {
  startedAt: number;
};

type SyncDebounceState = {
  timeout?: ReturnType<typeof setTimeout>;
  startedAt: number;
};

/**
 * A sync in flight. `rerun` records that another sync was asked for meanwhile;
 * `token` is what the attempt was started for, so a request for a reloaded
 * document or a new connection starts its own attempt instead of waiting on
 * one that can no longer report.
 */
type SyncQueueSlot = {
  rerun: boolean;
  token: { generation: number; cacheEntry: object };
  settled: Promise<void>;
};
type ChangeOrigin = "local" | "network" | "local-broadcast";
type LocalLoadMode = "load" | "loadOrCreate";
type QueryListener = (result: QueryResult<DocData<object> | undefined>) => void;
type DocCacheEntry<D, O> = {
  promisedDoc: Promise<D | undefined>;
  refCount: number;
  localVersion: number;
  deleted?: boolean;
  closing?: symbol;
  type: string;
  localLoadMode?: LocalLoadMode;
  queryResult: QueryResult<DocData<D> | undefined>;
  queryListeners: Set<QueryListener>;
  presence: Presence;
  presenceListeners: Set<(presence: Presence) => void>;
  /** Server batches of this document on the current connection. */
  stream?: DocStream<O>;
  /**
   * How many times the server said that this client lacks batches it did not
   * push. A subscription asked for before the last one may lack them too.
   */
  dirtyCount?: number;
};

const LOCAL_IDB_MAX_DEBOUNCE = 50;
const SERVER_BATCHES_TO_COMPACT = 500;
const STORAGE_GAP_TIMEOUT = 2000;
const REQUEST_TIMEOUT = 5000;

export class DocSyncClient<
  D extends object = object,
  S extends object = object,
  O extends object = object,
> {
  protected _docBinding: DocBinding<D, S, O>;
  // A failed local purge still blocks loading and sync until it can be retried.
  protected _deletions = new Map<string, Promise<void> | "retry">();
  protected _docsCache = new Map<string, DocCacheEntry<D, O>>();
  /**
   * Server batches stored on top of a snapshot before they are folded into it
   * (see `storedDoc.ts`).
   */
  protected _serverBatchesToCompact = SERVER_BATCHES_TO_COMPACT;
  /**
   * How long a server batch may wait for another tab of this device to store
   * the one before it, before this tab subscribes again (see `docStream.ts`).
   */
  protected _storageGapTimeout = STORAGE_GAP_TIMEOUT;
  /** How long a sync request waits for its response. */
  protected _requestTimeout = REQUEST_TIMEOUT;
  /** The server clock each live doc shows under its local edits. */
  protected _liveClocks = new WeakMap<D, number>();
  protected _localPromise: Promise<LocalResolved<S, O>>;
  /** Client-generated id for presence (works offline; sent in auth so server uses same key) */
  protected _clientId: string;
  protected _verifiedUserId?: string;
  /** Sent at login and part of the BroadcastChannel name. See `VERSION`. */
  protected _version = VERSION;
  protected _bcHelper?: BCHelper<D, S, O>;
  protected _socket: ClientSocket<S, O>;
  protected _connectionError: Error | undefined;
  protected _connectionAttempt?: symbol;
  /**
   * Single source of truth for the network state new subscriptions start from.
   * Reading it off the socket at subscription time would report `fetching` to a
   * query created right after a failed connection attempt, while every query
   * created before it sits on `paused`.
   */
  protected _connectionFetchStatus: "fetching" | "paused";
  protected _changeOrigin: ChangeOrigin = "local";

  // Flow control state (batching, debouncing, push queueing)
  protected _localOpsBatchState = new Map<string, LocalOpsBatchState<O>>();
  protected _localWrites = new Map<string, Promise<void>>();
  /** Writes to IndexedDB finished so far, for any document. */
  protected _finishedLocalWrites = 0;
  protected _syncDebounceState = new Map<string, SyncDebounceState>();
  protected _collabMaxDebounce: number;
  protected _singleClientMaxDebounce: number;
  protected _collabDocIds = new Set<string>();
  protected _presenceDebounceState = new Map<string, DeferredState<unknown>>();
  /** Documents with a sync in flight, at most one attempt per document. */
  protected _syncQueue = new Map<string, SyncQueueSlot>();
  /**
   * Bumped on every disconnect. A sync attempt remembers the generation it
   * started on and goes silent once it changes, so an ack that arrives after
   * a reconnect cannot touch state that a newer attempt owns.
   */
  protected _connectionGeneration = 0;
  protected _syncRetryState = new Map<string, SyncRetryState>();

  /** Typed as unknown so DocSyncClient remains covariant in O, S (assignable to DocSyncClient base). */
  protected _events = createClientEventEmitter();

  constructor(config: ClientConfig<D, S, O>) {
    const { docBinding, local } = config;
    this._docBinding = docBinding;
    this._clientId = crypto.randomUUID();
    const { timing } = config;
    this._collabMaxDebounce = Math.max(0, timing?.collabMaxDebounce ?? 50);
    this._singleClientMaxDebounce = Math.max(
      0,
      timing?.singleClientMaxDebounce ?? 3000,
    );

    const metadata = readLocalMetadata();
    this._socket = io(config.server.url, {
      auth: (cb) => {
        const connectionAttempt = Symbol();
        this._connectionAttempt = connectionAttempt;
        const auth = config.server.auth;
        const verifiedUserId = this._verifiedUserId;

        void metadata
          .then(async ({ deviceId, identity }) => {
            if (this._connectionAttempt !== connectionAttempt) return;
            const authPayload = {
              deviceId,
              clientId: this._clientId,
              claimedUserId: identity?.userId ?? verifiedUserId ?? null,
              version: this._version,
              supportsLocalPresence: true,
            };
            if (auth.mode === "request") {
              cb(authPayload);
              return;
            }
            const token = await auth.getToken();
            if (this._connectionAttempt !== connectionAttempt) return;
            cb({ ...authPayload, token });
          })
          .catch((error: unknown) => {
            if (this._connectionAttempt !== connectionAttempt) return;
            delete this._connectionAttempt;
            const connectionError = new DocSyncError(
              "ConnectionError",
              error instanceof Error ? error.message : String(error),
              { cause: error },
            );
            this._socket.disconnect();
            pauseQueries(this, connectionError);
            this._events.emit("disconnect", {
              reason: connectionError.message,
            });
          });
      },
      withCredentials: config.server.auth.mode === "request",
      // Performance optimizations for testing
      transports: ["websocket"], // Skip polling, go straight to WebSocket
    });

    this._connectionFetchStatus = this._socket.active ? "fetching" : "paused";

    this._localPromise = setupLocalPromise({
      client: this,
      providerFactory: local.provider,
      cachedIdentity: metadata.then(({ identity }) => identity),
    });

    // Queries surface local initialization failures, even when no socket identity arrives.
    void this._localPromise.catch(() => {
      // Handled by each document query when it awaits local initialization.
    });

    handleConnect({ client: this });
    handleDisconnect({ client: this });
    handleCollaboration({ client: this });
    handleOperations({ client: this });
    handleDirty({ client: this });
    this._socket.on("doc-deleted", ({ docId }) => {
      void receiveDeletion(this, docId);
    });
    handleServerPresence({ client: this });
  }

  connect() {
    if (this._socket.connected) return;

    // Keep the last connection error visible while recovery is only an
    // attempt. The successful `connect` event clears the client-wide error;
    // each loaded query clears its own error after its sync succeeds.
    // Loaded queries have to follow, or a document subscribed before the
    // reconnect would report `paused` while one subscribed after it reports
    // `fetching`, for the same client and the same socket.
    this._socket.connect();
    this._connectionFetchStatus = "fetching";
    dispatchAllDocQueriesConnected(this);
  }

  disconnect() {
    const wasConnected = this._socket.connected;
    delete this._connectionAttempt;
    this._socket.disconnect();
    this._connectionFetchStatus = "paused";
    // `_connectionError` is deliberately left in place. Disconnecting on
    // purpose adds no error, but it does not undo one either: if the previous
    // connection was rejected permanently, that rejection is still the last
    // thing that happened, and hiding it here would make a query created after
    // this call report a clean `pending` while every query loaded before it
    // still reports the error. Only a successful `connect` clears it.
    // Socket.IO only emits "disconnect" for a socket that had connected.
    // Disconnecting mid-handshake would otherwise leave every query on
    // "fetching" forever, because no listener ever runs.
    if (!wasConnected) {
      dispatchAllDocQueriesDisconnected(this);
    }
  }

  clearLocalIdentity() {
    return clearStoredLocalIdentity();
  }

  private _initialQueryResult(): QueryResult<DocData<D> | undefined> {
    const fetchStatus = this._connectionFetchStatus;
    return this._connectionError
      ? { status: "error", fetchStatus, error: this._connectionError }
      : { status: "pending", fetchStatus };
  }

  /**
   * Observe a document query with a stable snapshot and reactive updates.
   *
   * A successful query returns the document, or undefined if it wasn't found.
   * With `createIfMissing: true`, a local copy is created when needed.
   * In both modes, a confirmed deletion returns `{ docId, deleted: true }`
   * and prevents recreating that ID.
   *
   * To observe content changes, use `doc.onChange()` on the returned doc.
   *
   * @example
   * ```ts
   * const observer = client.getDocObserver({ type: "notes", id: "abc123" });
   * const render = () => {
   *   const result = observer.getSnapshot();
   *   if (result.status === "pending") console.log("Pending...");
   *   if (result.status === "success") console.log("Doc:", result.data?.doc);
   *   if (result.status === "error") console.error(result.error);
   * };
   * const unsubscribe = observer.subscribe(render);
   * render();
   *
   * // Clean up when done
   * unsubscribe();
   * ```
   */
  getDocObserver<T extends GetDocArgs>(
    args: T,
  ): DocObserver<
    T extends { createIfMissing: true } ? DocData<D> : DocData<D> | undefined
  > {
    type ObserverData = T extends { createIfMissing: true }
      ? DocData<D>
      : DocData<D> | undefined;

    // Another observer may have found no document. Keep a stable pending
    // snapshot until this observer has created its local copy.
    const creating = { status: "pending", fetchStatus: "fetching" } as const;
    const paused = { status: "pending", fetchStatus: "paused" } as const;
    let currentResult =
      this._docsCache.get(args.id)?.queryResult ?? this._initialQueryResult();
    const listeners = new Set<() => void>();
    let unsubscribeFromDoc: (() => void) | undefined;

    const getSnapshot = () => {
      const result = this._docsCache.get(args.id)?.queryResult ?? currentResult;
      if (args.createIfMissing && result.status === "success" && !result.data)
        return result.fetchStatus === "paused" ? paused : creating;
      return result as QueryResult<ObserverData>;
    };
    const subscribe = (listener: () => void) => {
      listeners.add(listener);

      if (!unsubscribeFromDoc) {
        let isStartingSubscription = true;
        unsubscribeFromDoc = this._subscribeDoc(args, (nextResult) => {
          if (nextResult === currentResult) return;
          currentResult = nextResult;
          // External-store consumers read the snapshot again immediately after
          // subscribing, so the initial synchronous update needs no callback.
          if (isStartingSubscription) return;
          let firstError: { value: unknown } | undefined;
          for (const currentListener of [...listeners]) {
            try {
              currentListener();
            } catch (error: unknown) {
              firstError ??= { value: error };
            }
          }
          if (firstError) throw firstError.value;
        });
        isStartingSubscription = false;
      }

      return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || !unsubscribeFromDoc) return;
        const unsubscribe = unsubscribeFromDoc;
        unsubscribeFromDoc = undefined;
        unsubscribe();
      };
    };

    return { getSnapshot, subscribe };
  }

  private _subscribeDoc(
    args: GetDocArgs,
    onChange: (result: QueryResult<DocData<D> | undefined>) => void,
  ): () => void {
    const type = args.type;
    const docId = args.id;
    const createIfMissing =
      "createIfMissing" in args && args.createIfMissing === true;
    const localLoadMode = createIfMissing ? "loadOrCreate" : "load";
    const listener = onChange as QueryListener;

    const existingCacheEntry = this._docsCache.get(docId);
    if (existingCacheEntry) {
      existingCacheEntry.refCount += 1;
      existingCacheEntry.queryListeners.add(listener);
      listener(existingCacheEntry.queryResult);

      // Deliberately not gated on `status === "success"`: a query can hold data
      // together with a later error, and treating that as "no document" would
      // reload the doc and swap out the live instance the caller is editing.
      const hasDoc = existingCacheEntry.queryResult.data !== undefined;

      if (
        !existingCacheEntry.deleted &&
        createIfMissing &&
        existingCacheEntry.localLoadMode !== "loadOrCreate" &&
        !hasDoc
      ) {
        existingCacheEntry.localLoadMode = "loadOrCreate";
        const promisedDoc = this._loadOrCreateDoc(docId, type);
        existingCacheEntry.promisedDoc = promisedDoc;
        this._observePromisedDoc(docId, promisedDoc, "loadOrCreate");
      }
    } else {
      // Create cache entry immediately so getPresence can subscribe
      const promisedDoc = this._loadOrCreateDoc(
        docId,
        createIfMissing ? type : undefined,
      );
      const queryResult = this._initialQueryResult();
      const cacheEntry: DocCacheEntry<D, O> = {
        promisedDoc,
        refCount: 1,
        localVersion: 0,
        type,
        localLoadMode,
        queryResult,
        queryListeners: new Set([listener]),
        presence: {},
        presenceListeners: new Set(),
      };
      this._docsCache.set(docId, cacheEntry);
      void this._localPromise.then(
        () => {
          if (this._docsCache.get(docId) === cacheEntry) {
            this._bcHelper?.broadcast({ type: "PRESENCE_REQUEST", docId });
          }
        },
        () => undefined,
      );
      listener(queryResult);
      this._observePromisedDoc(docId, promisedDoc, localLoadMode);
    }

    return () => {
      this._docsCache.get(docId)?.queryListeners.delete(listener);
      void this._unloadDoc(docId);
    };
  }

  protected _emitQueryResult(
    docId: string,
    result: QueryResult<DocData<D> | undefined>,
  ): void {
    this._emitQueryResults([{ docId, result }]);
  }

  protected _emitQueryResults(
    updates: ReadonlyArray<{
      docId: string;
      result: QueryResult<DocData<D> | undefined>;
    }>,
  ): void {
    const notifications: Array<{
      listeners: QueryListener[];
      result: QueryResult<DocData<D> | undefined>;
    }> = [];

    // Commit every snapshot before calling user code. A listener that reads a
    // different document must never see a half-applied connection transition.
    for (const { docId, result } of updates) {
      const cacheEntry = this._docsCache.get(docId);
      if (!cacheEntry || result === cacheEntry.queryResult) continue;
      if (cacheEntry.queryResult.data?.deleted) continue;
      cacheEntry.queryResult = result;
      notifications.push({ listeners: [...cacheEntry.queryListeners], result });
    }

    let firstError: { value: unknown } | undefined;
    for (const { listeners, result } of notifications) {
      for (const listener of listeners) {
        try {
          listener(result);
        } catch (error: unknown) {
          firstError ??= { value: error };
        }
      }
    }
    if (firstError) throw firstError.value;
  }

  private _observePromisedDoc(
    docId: string,
    promisedDoc: Promise<D | undefined>,
    localLoadMode: LocalLoadMode,
  ): void {
    void (async () => {
      try {
        const doc = await promisedDoc;
        const cacheEntry = this._docsCache.get(docId);
        if (!cacheEntry) return;
        if (cacheEntry.promisedDoc !== promisedDoc) return;
        delete cacheEntry.localLoadMode;

        if (doc) {
          setupDocChangeListener(this, { doc, docId });
          this._events.emit("docLoad", {
            docId,
            source: localLoadMode === "loadOrCreate" ? "created" : "local",
            refCount: cacheEntry.refCount,
          });
        }

        if (doc) {
          dispatchLocalDocFound(this, docId, { doc, docId });
        }

        if (this._socket.connected) {
          void handleSync(this, docId);
        }
      } catch (e) {
        const cacheEntry = this._docsCache.get(docId);
        if (!cacheEntry) return;
        if (cacheEntry.promisedDoc !== promisedDoc) return;
        delete cacheEntry.localLoadMode;

        const error = e instanceof Error ? e : new Error(String(e));
        dispatchLocalQueryError(this, docId, error);
      }
    })();
  }

  /**
   * Subscribe to presence updates for a document.
   * Multiple listeners can be registered for the same document.
   * @param args - The arguments for the getPresence request.
   * @param onChange - The callback to invoke when the presence changes.
   * @returns A function to unsubscribe from presence updates.
   */
  getPresence(
    args: { docId: string | undefined },
    onChange: (presence: Presence) => void,
  ): () => void {
    const { docId } = args;
    if (!docId) return () => void undefined;
    const cacheEntry = this._docsCache.get(docId);

    if (!cacheEntry) {
      throw new Error(
        `Cannot subscribe to presence for document "${docId}" - document not loaded.`,
      );
    }

    // Add listener to the set
    cacheEntry.presenceListeners.add(onChange);

    // Immediately call with current presence if available
    if (Object.keys(cacheEntry.presence).length > 0) {
      onChange(cacheEntry.presence);
    }

    // Return unsubscribe function that removes only this listener
    return () => {
      const entry = this._docsCache.get(docId);
      if (entry) {
        entry.presenceListeners.delete(onChange);
      }
    };
  }

  setPresence({ docId, presence }: { docId: string; presence: unknown }) {
    void handlePresence(this, { docId, presence });
  }

  protected _applyOperationsFrom(
    origin: Exclude<ChangeOrigin, "local">,
    doc: D,
    operations: O,
    flags?: TransactionFlags,
  ): void {
    this._changeOrigin = origin;
    try {
      this._docBinding.applyOperations(doc, operations, flags);
    } finally {
      this._changeOrigin = "local";
    }
  }

  private async _loadOrCreateDoc(
    docId: string,
    type?: string,
  ): Promise<D | undefined> {
    const local = await this._localPromise;
    if (!local) return undefined;

    if (this._deletions.has(docId)) {
      invalidateDeletedDoc(this, docId);
      void receiveDeletion(this, docId);
      return undefined;
    }
    const { provider } = local;
    const loaded = await provider.transaction("readwrite", async (ctx) => {
      if (await ctx.isDeleted({ docId })) return "deleted" as const;
      // Try to load existing doc
      const stored = await readStoredDoc(ctx, docId);
      const localOperations = await ctx.getOperations({ docId });

      if (stored) {
        const doc = deserializeStoredDoc(this, docId, stored);
        this._liveClocks.set(doc, stored.clock);
        localOperations.forEach(({ operations: operationsBatch }) => {
          operationsBatch.forEach((operations) => {
            this._docBinding.applyOperations(doc, operations, {
              skipUndo: true,
            });
          });
        });
        return doc;
      }

      // Create new doc if type provided
      if (type) {
        const { doc } = this._docBinding.create(type, docId);
        this._liveClocks.set(doc, 0);
        if (localOperations.length)
          throw new Error(
            `Doc ${docId} has operations stored locally but no serialized doc found`,
          );
        // Save the new doc to IDB
        await ctx.saveSerializedDoc({
          serializedDoc: this._docBinding.serialize(doc),
          docId,
          clock: 0,
        });
        return doc;
      }

      return undefined;
    });
    if (loaded !== "deleted") return loaded;
    invalidateDeletedDoc(this, docId);
    return undefined;
  }

  protected _clearDocState(docId: string) {
    clearSyncRetry(this, docId);
    clearTimeout(this._syncDebounceState.get(docId)?.timeout);
    this._syncDebounceState.delete(docId);
    clearTimeout(this._presenceDebounceState.get(docId)?.timeout);
    this._presenceDebounceState.delete(docId);
    this._collabDocIds.delete(docId);
  }

  /**
   * Decrease the reference count of a document and, if it is 0, delete the document from the cache.
   */
  protected async _unloadDoc(docId: string) {
    const cacheEntry = this._docsCache.get(docId);
    if (!cacheEntry) return;
    if (cacheEntry.refCount > 1) {
      cacheEntry.refCount -= 1;
      this._events.emit("docUnload", { docId, refCount: cacheEntry.refCount });
    } else {
      cacheEntry.refCount = 0;
      this._events.emit("docUnload", { docId, refCount: 0 });

      const closing = Symbol();
      cacheEntry.closing = closing;
      const canDispose = () =>
        this._docsCache.get(docId) === cacheEntry &&
        cacheEntry.refCount === 0 &&
        cacheEntry.closing === closing;

      await cacheEntry.promisedDoc;
      // Keep the same instance available to a quick reopen until storage is
      // durable. This also waits for a write that already took the batch.
      await this._flushLocalOperations(docId, { sync: false });
      if (!canDispose()) return;
      if (this._socket.connected) {
        // Let an existing request acknowledge only the batches it read, then
        // send a follow-up only when newer local operations remain.
        await this._syncQueue.get(docId)?.settled;
        if (!canDispose()) return;
        const local = await this._localPromise;
        const hasPendingOperations = await local.provider.transaction(
          "readonly",
          async (ctx) => (await ctx.getOperations({ docId })).length > 0,
        );
        if (hasPendingOperations) {
          await handleSync(this, docId);
          await this._syncQueue.get(docId)?.settled;
        }
      }
      if (!canDispose()) return;
      // Reconciliation may have replaced the instance during the final sync.
      const doc = await cacheEntry.promisedDoc;
      if (canDispose()) {
        this._docsCache.delete(docId);
        if (this._presenceDebounceState.has(docId)) {
          this._bcHelper?.broadcast({
            type: "PRESENCE",
            docId,
            presence: { [this._clientId]: null },
          });
        }
        this._clearDocState(docId);
        // Also without a document: the server pushes it once it exists.
        await handleUnsubscribe(this._socket, { docId });
        if (doc) this._docBinding.dispose(doc);
      }
    }
  }

  onLocalOperations({ docId, operations }: { docId: string; operations: O[] }) {
    if (this._docsCache.get(docId)?.deleted) return;
    // Get or create the batch state for this document
    let state = this._localOpsBatchState.get(docId);
    const now = Date.now();
    const syncMaxDebounce = this._collabDocIds.has(docId)
      ? this._collabMaxDebounce
      : this._singleClientMaxDebounce;

    if (!state) {
      // Create new state with empty queue
      state = { data: [], startedAt: now };
      this._localOpsBatchState.set(docId, state);
    }

    // Add operations to queue
    if (operations.length > 0) {
      state.data.push(...operations);
    }

    if (now - state.startedAt >= LOCAL_IDB_MAX_DEBOUNCE) {
      void this._flushLocalOperations(docId, { sync: false });
    } else {
      state.timeout ??= setTimeout(
        () => {
          void this._flushLocalOperations(docId, { sync: false });
        },
        LOCAL_IDB_MAX_DEBOUNCE - (now - state.startedAt),
      );
    }

    this._debounceSync(docId, syncMaxDebounce, now);
  }

  protected _debounceSync(
    docId: string,
    maxDebounce: number,
    now: number,
  ): void {
    let state = this._syncDebounceState.get(docId);

    if (!state) {
      state = { startedAt: now };
      this._syncDebounceState.set(docId, state);
    }

    if (maxDebounce === 0 || now - state.startedAt >= maxDebounce) {
      void handleSync(this, docId);
      return;
    }

    if (state.timeout !== undefined) return;

    state.timeout = setTimeout(
      () => {
        void handleSync(this, docId);
      },
      maxDebounce - (now - state.startedAt),
    );
  }

  protected _sync(docId: string) {
    return handleSync(this, docId);
  }

  protected async _flushLocalOperations(
    docId: string,
    options?: { sync?: boolean },
  ): Promise<boolean> {
    const previous = this._localWrites.get(docId);
    if (previous) {
      await previous;
      return this._flushLocalOperations(docId, options);
    }
    const currentState = this._localOpsBatchState.get(docId);
    if (!currentState) return false;

    const opsToSave = currentState.data;
    clearTimeout(currentState.timeout);
    this._localOpsBatchState.delete(docId);

    if (opsToSave.length > 0) {
      const write = (async () => {
        const local = await this._localPromise;
        const deleted = await local.provider.transaction(
          "readwrite",
          async (ctx) => {
            // A disconnected tab may have missed another tab's deletion.
            if (await ctx.isDeleted({ docId })) return true;
            await ctx.saveOperations({ docId, operations: opsToSave });
            return false;
          },
        );
        if (deleted) await receiveDeletion(this, docId);
      })();
      this._localWrites.set(docId, write);
      try {
        await write;
      } catch (error) {
        if (this._docsCache.get(docId)?.deleted) return false;
        const newer = this._localOpsBatchState.get(docId);
        this._localOpsBatchState.set(docId, {
          ...newer,
          startedAt: currentState.startedAt,
          data: [...opsToSave, ...(newer?.data ?? [])],
        });
        throw error;
      } finally {
        this._localWrites.delete(docId);
        this._finishedLocalWrites += 1;
      }
      if (options?.sync !== false) void handleSync(this, docId);
      return true;
    }
    return false;
  }

  protected async _checkDeletion(docId: string) {
    const { provider } = await this._localPromise;
    const isDeleted = await provider.transaction("readonly", (ctx) =>
      ctx.isDeleted({ docId }),
    );
    if (!isDeleted) return false;
    // The socket may already have invalidated this entry while we read the marker.
    if (invalidateDeletedDoc(this, docId))
      this._events.emit("deletion", { docId, status: "deleted" });
    return true;
  }

  /**
   * Register a listener for an event. Returns an unsubscribe function.
   * Event payload type is inferred from the event name (first argument).
   * @example
   * const off = client.on("connect", () => { ... });
   * client.on("docUnload", (ev) => { ... }); // ev is DocUnloadEvent
   * off(); // unsubscribe
   */
  on<K extends ClientEventName>(
    event: K,
    listener: (payload: ClientEventMap<O, S>[K]) => void,
  ): () => void {
    return this._events.on(
      event,
      listener as (payload: ClientEventMap<unknown, unknown>[K]) => void,
    );
  }
}
