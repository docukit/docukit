import { seedMetadata } from "../../metadataUtils.js";
import {
  DocSyncClient,
  indexedDBProvider,
  type ClientConfig,
} from "@docukit/docsync/client";
import { defineNode, type JsonDoc, type Operations } from "@docukit/docnode";
import { ulid } from "ulid";
import { vi, type Mock } from "vitest";

// ============================================================================
// Node Definitions
// ============================================================================

const TestNode = defineNode({ type: "test" });
export const ChildNode = defineNode({ type: "child" });

// ============================================================================
// Generators
// ============================================================================

let testUserCounter = 0;

/** Generates a unique userId for test isolation (separate IndexedDB databases) */
const generateTestUserId = () =>
  `client-test-${Date.now()}-${++testUserCounter}`;

/** Generates a unique docId (must be lowercase ULID) */
export const generateDocId = () => ulid().toLowerCase();

// ============================================================================
// Doc Configs
// ============================================================================

const docConfigs = [
  { type: "test", extensions: [{ nodes: [TestNode, ChildNode] }] },
];

// ============================================================================
// Operations Factory
// ============================================================================

/** Creates test operations - the content doesn't matter for sync tests */
export const ops = (data: Record<string, string> = {}): Operations => [
  "",
  [
    3,
    ...Object.entries(data).flatMap(([key, value]) => ["testNode", key, value]),
  ],
];

/**
 * The part of a sync request a test checks. Typed loosely: TypeScript gives up
 * matching the type of the operations (recursive JSON) deep inside `expect`.
 */
export const syncRequest = (
  docId: string,
  operations: Operations[],
): Record<string, unknown> => ({ docId, operations });

/** Empty operations: a batch with only its head. */
export const emptyOps = (): Operations => [""];

// ============================================================================
// Client Factory
// ============================================================================

/**
 * Creates a DocSyncClient for testing.
 */
export const createClient = async () => {
  const userId = generateTestUserId();
  await seedMetadata(userId);

  const config: ClientConfig = {
    server: {
      url: "ws://localhost:8081",
      auth: { mode: "token", getToken: () => "test-token" },
    },
    docConfigs,
    local: { provider: indexedDBProvider },
  };

  const client = new DocSyncClient(config);

  // Wait for lazy initialization
  await client["_localPromise"];
  client.disconnect();
  client["_socket"].connected = true;

  return client;
};

// ============================================================================
// Async Helpers
// ============================================================================

/** Wait for async operations to complete */
export const tick = (ms = 3) =>
  new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================================
// Sync Payload Helpers
// ============================================================================

type SyncPayload = {
  docId: string;
  operations: Operations[];
  serializedDoc: JsonDoc | null;
  clock: number;
};

export const s = (payload: Partial<SyncPayload> = {}): SyncPayload => ({
  docId: "test-doc",
  operations: [],
  serializedDoc: null,
  clock: 1,
  ...payload,
});

// ============================================================================
// Doc Setup Helper
// ============================================================================

/**
 * Sets up a doc with an initial serialized state and optional operations.
 * This is the common setup pattern used across most tests.
 */
export const setupDocWithOperations = async (
  client: DocSyncClient,
  docId: string,
  options: { clock?: number; operations?: Operations[] } = {},
) => {
  const { clock = 0, operations = [emptyOps()] } = options;
  const docTypes = client["_docTypes"];
  const provider = (await client["_localPromise"]).provider;
  const doc = docTypes.create("test", docId);

  await provider.transaction("readwrite", async (ctx) => {
    await ctx.saveSerializedDoc({
      serializedDoc: doc.toJSON({ unsafe: true }),
      docId,
      clock,
    });
    await ctx.saveOperations({ docId, operations });
  });

  return { doc };
};

/**
 * Saves operations to the provider (without a serialized doc).
 * Used when testing operations-only scenarios.
 */
export const saveOperations = async (
  client: DocSyncClient,
  docId: string,
  operations: Operations[] = [emptyOps()],
) => {
  const provider = (await client["_localPromise"]).provider;
  await provider.transaction("readwrite", (ctx) =>
    ctx.saveOperations({ docId, operations }),
  );
};

/**
 * Gets operations count from provider.
 */
export const getOperationsCount = async (
  client: DocSyncClient,
  docId: string,
) => {
  const provider = (await client["_localPromise"]).provider;
  const ops = await provider.transaction("readonly", (ctx) =>
    ctx.getOperations({ docId }),
  );
  return ops.flatMap((batch) => batch.operations).length;
};

/**
 * Gets stored doc clock from provider.
 */
export const getStoredClock = async (client: DocSyncClient, docId: string) => {
  const provider = (await client["_localPromise"]).provider;
  const stored = await provider.transaction("readonly", (ctx) =>
    ctx.getSerializedDoc({ docId }),
  );
  return stored?.clock;
};

/**
 * The next document that the client loads fails to import an undo history.
 * `onImport` runs right before it fails.
 */
export const failNextHistoryImport = (
  client: DocSyncClient,
  error: Error,
  onImport?: () => void,
) => {
  const docTypes = client["_docTypes"];
  const load = docTypes.load.bind(docTypes);
  vi.spyOn(docTypes, "load").mockImplementationOnce((...args) => {
    const doc = load(...args);
    vi.spyOn(doc.undoManager, "importHistory").mockImplementation(() => {
      onImport?.();
      throw error;
    });
    return doc;
  });
};

export const cacheDoc = (
  client: DocSyncClient,
  docId: string,
  doc = client["_docTypes"].create("test", docId),
) => {
  client["_docsCache"].set(docId, {
    promisedDoc: Promise.resolve(doc),
    refCount: 1,
    localVersion: 0,
    type: "test",
    queryResult: {
      status: "success",
      fetchStatus: "idle",
      data: { doc, docId },
    },
    queryListeners: new Set(),
    presence: {},
    presenceListeners: new Set(),
  });
  return doc;
};

// ============================================================================
// Sync Status (for tests)
// ============================================================================

/**
 * Reads the sync flow-control state of a document off the client's queue:
 * "idle" when nothing is in flight, "pushing" while one sync runs, and
 * "pushing-with-pending" when another sync was requested during that run.
 */
export const syncStatus = (client: DocSyncClient, docId: string) => {
  const slot = client["_syncQueue"].get(docId);
  if (!slot) return "idle";
  return slot.rerun ? "pushing-with-pending" : "pushing";
};

// ============================================================================
// Sync Trigger (for tests)
// ============================================================================

/**
 * Triggers a sync for the given doc by invoking the same "dirty" handler
 * the client registers when the server says the doc has pending ops.
 * Calls the handler directly so sync runs without going through socket.emit.
 */
export const triggerSync = (client: DocSyncClient, docId: string): void => {
  // Ensure a cache entry exists so handleSync can read the type
  if (!client["_docsCache"].has(docId)) {
    cacheDoc(client, docId);
  }

  const socket = client["_socket"] as unknown as {
    listeners: (e: string) => ((payload: { docId: string }) => void)[];
  };
  const fns = socket.listeners("dirty");
  if (fns.length > 0 && typeof fns[0] === "function") {
    fns[0]({ docId });
  }
};

// ============================================================================
// Test Spies
// ============================================================================

/**
 * Creates a request spy by intercepting socket emit calls.
 * Keeps the old testing API shape: (event, payload) => Promise<response>.
 */
export const spyOnRequest = (client: DocSyncClient) => {
  type RequestFn = (
    event: string,
    payload: { docId: string; [key: string]: unknown },
  ) => Promise<unknown>;
  const requestSpy = vi.fn<RequestFn>();
  type SocketEmitLike = {
    emit: (
      event: string,
      payload: unknown,
      cb?: (res: unknown) => void,
    ) => unknown;
  };
  const socket = client["_socket"] as unknown as SocketEmitLike;
  const originalEmit = socket.emit.bind(socket);
  vi.spyOn(socket, "emit").mockImplementation(
    (event: string, payload: unknown, cb?: (res: unknown) => void) => {
      const maybeResult = requestSpy(
        event,
        payload as { docId: string; [key: string]: unknown },
      );
      if (maybeResult === undefined) {
        return originalEmit(event, payload, cb);
      }
      const pending = Promise.resolve(maybeResult);
      void pending
        .then((result) => {
          cb?.(result);
        })
        .catch((error) => {
          cb?.({
            error: {
              type: "DatabaseError",
              message: error instanceof Error ? error.message : String(error),
            },
          });
        });
      return socket;
    },
  );
  return requestSpy as unknown as Mock<RequestFn>;
};
