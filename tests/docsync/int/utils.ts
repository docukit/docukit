import { seedMetadata } from "../metadataUtils.js";
import {
  DocSyncClient,
  indexedDBProvider,
  type ClientConfig,
} from "@docukit/docsync/client";
import type { DocBinding } from "@docukit/docsync";
import { DocNodeBinding } from "@docukit/docsync/docnode";
import {
  type Doc,
  type JsonDoc,
  type Operations,
  type DocNode,
} from "@docukit/docnode";
import {
  _INTERNAL_decodeCrdtOperations as decodeCrdt,
  _INTERNAL_decodeOperations as decodeOrdered,
} from "@docukit/docnode/internal";
import { ulid } from "ulid";
import { expect, inject, vi, type Mock } from "vitest";
import { ChildNode, docConfigOf } from "./docConfig.js";
import { isCrdt } from "../../utils/mode.js";

// ============================================================================
// Miscellaneous
// ============================================================================

/**
 * Waits for async operations to complete.
 * Use sparingly - prefer explicit waitFor conditions when possible.
 */
const tick = (ms = 3) => new Promise((resolve) => setTimeout(resolve, ms));
const animationFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const testBroadcastChannels = new Map<string, Set<TestBroadcastChannel>>();

class TestBroadcastChannel extends EventTarget implements BroadcastChannel {
  onmessage: ((this: BroadcastChannel, ev: MessageEvent) => unknown) | null =
    null;
  onmessageerror:
    | ((this: BroadcastChannel, ev: MessageEvent) => unknown)
    | null = null;

  #closed = false;

  constructor(readonly name: string) {
    super();
    const channels = testBroadcastChannels.get(name) ?? new Set();
    channels.add(this);
    testBroadcastChannels.set(name, channels);
  }

  postMessage(message: unknown): void {
    const channels = testBroadcastChannels.get(this.name);
    if (!channels) return;

    for (const channel of channels) {
      if (channel === this) continue;
      queueMicrotask(() => {
        if (channel.#closed) return;
        const event = new MessageEvent("message", { data: message });
        channel.onmessage?.call(channel, event);
        channel.dispatchEvent(event);
      });
    }
  }

  close(): void {
    this.#closed = true;
    const channels = testBroadcastChannels.get(this.name);
    if (!channels) return;
    channels.delete(this);
    if (channels.size === 0) {
      testBroadcastChannels.delete(this.name);
    }
  }
}

const testBroadcastChannel: typeof BroadcastChannel = TestBroadcastChannel;

/** A channel of the tabs that the test clients make, as another tab opens it. */
export const openTestChannel = (name: string): BroadcastChannel =>
  new TestBroadcastChannel(name);

export const waitForLocalBroadcast = async (): Promise<void> => {
  await animationFrame();
  await animationFrame();
};

// ============================================================================
// Constants
// ============================================================================

// Extend globalThis to include test server port (set by globalSetup)
declare global {
  var __TEST_SERVER_PORT__: number | undefined;
}

/**
 * Get the test server URL with the dynamically assigned port.
 * The port is set by globalSetup.ts and stored in globalThis.
 */
export const getTestServerUrl = (ownPort?: number): string => {
  const injectedPort: number | undefined = inject("testServerPort");
  const port =
    ownPort ?? injectedPort ?? globalThis.__TEST_SERVER_PORT__ ?? 8082;
  return `ws://localhost:${port}`;
};

// ============================================================================
// Node Definitions
// ============================================================================

export const testDocConfig = docConfigOf(inject("mode"));

// ============================================================================
// Doc Binding
// ============================================================================

const createDocBinding = () => DocNodeBinding([testDocConfig]);

// ============================================================================
// Generators
// ============================================================================

const runId = crypto.randomUUID();
let clientCounter = 0;

export const generateUserId = () =>
  `integration-user-${runId}-${++clientCounter}`;

export const generateDocId = () => ulid().toLowerCase();

// ============================================================================
// Token Helpers
// ============================================================================

/**
 * Creates a test token for authentication.
 * Token format: "test-token-{userId}"
 */
export const createTestToken = (userId: string) => `test-token-${userId}`;

// ============================================================================
// Types
// ============================================================================

type EmitForTests = (
  event: string,
  payload: { docId: string; [key: string]: unknown },
  ack?: (response: unknown) => void,
) => void;

type ClientUtils = {
  client: DocSyncClient<Doc, JsonDoc, Operations>;
  doc: Doc | undefined;
  loadDoc: (options?: { createIfMissing: boolean }) => Promise<void>;
  unLoadDoc: () => void;
  addChild: (text: string) => void;
  addChildSkippingUndo: (text: string) => void;
  assertIDBDoc: (expected?: { doc: string[]; ops: string[] }) => Promise<void>;
  assertMemoryDoc: (children?: string[]) => Promise<void>;
  assertCanUndo: (expected: boolean) => Promise<void>;
  /** The clock of the copy this client saved in IndexedDB. */
  storedClock: () => Promise<number | undefined>;
  reqSpy: Mock<EmitForTests>;
  disconnect: () => void;
  connect: () => void;
  /** Records what each sync from now on carried in each direction. */
  recordSyncs: () => SyncSummary[];
  /**
   * Simulates a slow uplink for this client: the next sync request is built
   * normally (the pending batch is already read) but is not put on the wire
   * until `release()` is called.
   */
  holdNextSyncRequest: (stage?: "request" | "response") => {
    captured: Promise<void>;
    release: () => void;
    restore: () => void;
  };
  holdPresenceUpdates: () => {
    pending: () => number;
    releaseNext: () => void;
    restore: () => void;
  };
};

type SyncSummary = {
  sentDoc: boolean;
  receivedDoc: boolean;
  askedForDoc: boolean;
};

const summarizeResponse = (response: unknown) => {
  const data =
    typeof response === "object" &&
    response !== null &&
    "data" in response &&
    typeof response.data === "object" &&
    response.data !== null
      ? response.data
      : {};
  return {
    receivedDoc: "serializedDoc" in data && data.serializedDoc !== null,
    askedForDoc:
      "needsSerializedDoc" in data && data.needsSerializedDoc === true,
  };
};

type DeviceOptions = {
  userId?: string;
  deviceId?: string;
  /** Connects to this server of the test instead of the one of the others. */
  port?: number;
};

type ClientsSetup = {
  docId: string;
  reference: ClientUtils;
  otherTab: ClientUtils;
  otherDevice: ClientUtils;
  /**
   * A new device ID with a fresh account. `userId` gives it an existing
   * account, and `deviceId` the browser of another device.
   */
  addNewDevice: (options?: DeviceOptions) => Promise<ClientUtils>;
  /**
   * Another tab of the reference user that runs another DocSync version, like
   * a tab left open across a deploy. The server rejects it, so it works
   * offline.
   */
  addTabOfVersion: (
    version: number,
  ) => Promise<{ tab: ClientUtils; versionMismatches: () => number }>;
};

// ============================================================================
// Test Wrapper (Setup + Cleanup)
// ============================================================================

/**
 * Test wrapper that creates clients, runs the test callback, and cleans up.
 * This ensures cleanup always happens, even if the test fails.
 */
export const testWrapper = async (
  callback: (clients: ClientsSetup) => Promise<void>,
  /** A server of the test's own (see `startOwnServer`) instead of the shared one. */
  options?: { port?: number },
): Promise<void> => {
  const url = getTestServerUrl(options?.port);
  const clients = await setupClients(url);
  const newDevices: ClientUtils[] = [];
  const addNewDevice = async (options?: DeviceOptions) => {
    const device = await createDevice(
      clients.docId,
      createDocBinding(),
      options?.port ? getTestServerUrl(options.port) : url,
      options,
    );
    newDevices.push(device);
    return device;
  };
  const addTabOfVersion = async (version: number) => {
    const { userId } = (await clients.reference.client["_localPromise"])
      .identity;
    let versionMismatches = 0;
    const client = await createClientWithConfig({
      url,
      userId,
      deviceId: crypto.randomUUID(),
      token: createTestToken(userId),
      docBinding: createDocBinding(),
      version,
      beforeConnect: (client) => {
        client.on("versionMismatch", () => versionMismatches++);
      },
    });
    const tab = await createClientUtils(client, clients.docId, userId, {
      online: false,
    });
    newDevices.push(tab);
    return { tab, versionMismatches: () => versionMismatches };
  };

  try {
    await callback({ ...clients, addNewDevice, addTabOfVersion });
  } finally {
    const allDevices = [
      clients.reference,
      clients.otherTab,
      clients.otherDevice,
      ...newDevices,
    ];

    // Cleanup: unload docs
    for (const device of allDevices) device.unLoadDoc();

    // Cleanup: close connections
    const allClients = allDevices.map((device) => device.client);

    for (const client of allClients) {
      const socket = client["_socket"];
      if (socket?.connected) {
        socket.disconnect();
      }
    }

    // Let disconnect handlers run (they call _sendMessage to notify other tabs).
    // Close BroadcastChannel only after that to avoid "Channel is closed" errors.
    await tick(15);

    for (const client of allClients) {
      client["_bcHelper"]?.close();
    }

    await tick(15);
  }
};

// ============================================================================
// Client Factory
// ============================================================================

/**
 * Creates a DocSyncClient with specific configuration.
 */
export const createClientWithConfig = async <
  D extends object,
  S extends object,
  O extends object,
>(config: {
  url: string;
  userId: string;
  deviceId: string;
  token: string;
  docBinding: DocBinding<D, S, O>;
  /** Runs this client as another DocSync version. */
  version?: number;
  /** Runs right after the constructor, before the client can connect. */
  beforeConnect?: (client: DocSyncClient<D, S, O>) => void;
}) => {
  await seedMetadata(config.userId, config.deviceId);
  const { version } = config;

  const clientConfig: ClientConfig<D, S, O> = {
    server: {
      url: config.url,
      auth: { mode: "token", getToken: () => config.token },
    },
    timing: { collabMaxDebounce: 50, singleClientMaxDebounce: 50 },
    docBinding: config.docBinding,
    local: {
      // Each version has its own IndexedDB database, so another version must
      // not open this version's one.
      provider:
        version === undefined
          ? indexedDBProvider
          : (identity) =>
              indexedDBProvider({ userId: `${identity.userId}:v${version}` }),
    },
  };

  const currentBroadcastChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = testBroadcastChannel;
  try {
    const client = new DocSyncClient(clientConfig);
    if (version !== undefined) client["_version"] = version;
    config.beforeConnect?.(client);
    await client["_localPromise"];
    return client;
  } finally {
    globalThis.BroadcastChannel = currentBroadcastChannel;
  }
};

// ============================================================================
// Client Setup (Internal)
// ============================================================================

const createDevice = async (
  docId: string,
  docBinding: ReturnType<typeof createDocBinding>,
  url: string,
  {
    userId = generateUserId(),
    deviceId = crypto.randomUUID(),
  }: DeviceOptions = {},
): Promise<ClientUtils> => {
  const client = await createClientWithConfig({
    url,
    userId,
    deviceId,
    token: createTestToken(userId),
    docBinding,
  });
  return createClientUtils(client, docId, userId);
};

const setupClients = async (
  url: string,
): Promise<Omit<ClientsSetup, "addNewDevice" | "addTabOfVersion">> => {
  const docId = generateDocId();
  const docBinding = createDocBinding();

  // Reference: local + RT + BC enabled (userId1)
  const referenceUserId = generateUserId();
  const referenceDeviceId = crypto.randomUUID();
  const referenceClient = await createClientWithConfig({
    url,
    userId: referenceUserId,
    deviceId: referenceDeviceId,
    token: createTestToken(referenceUserId),
    docBinding,
  });

  // OtherTab: local + RT + BC enabled (same userId1 as reference)
  const otherTabClient = await createClientWithConfig({
    url,
    userId: referenceUserId, // Same user for broadcast channel and IDB sharing
    deviceId: referenceDeviceId,
    token: createTestToken(referenceUserId),
    docBinding,
  });

  // OtherDevice: local enabled with different userId2, RT enabled, BC disabled
  const otherDevice = await createDevice(docId, docBinding, url);

  return {
    docId,
    reference: await createClientUtils(referenceClient, docId, referenceUserId),
    otherTab: await createClientUtils(otherTabClient, docId, referenceUserId),
    otherDevice,
  };
};

// ============================================================================
// Client Utils Factory
// ============================================================================

const createClientUtils = async (
  client: DocSyncClient<Doc, JsonDoc, Operations>,
  docId: string,
  userId: string,
  /** `online: false` for a client the server rejects: it works offline. */
  { online } = { online: true },
): Promise<ClientUtils> => {
  let cleanup: (() => void) | undefined;
  let cachedDoc: Doc | undefined;

  const api = client;

  const socket = api["_socket"];
  // Captured before the spy replaces `emit`, so a mocked implementation can
  // still put the real request on the wire. Narrowed the same way the client
  // narrows it in `request.ts`: every client-to-server event is (payload, ack).
  const sendToServer = socket.emit.bind(socket) as EmitForTests;
  const reqSpy = vi.spyOn(socket, "emit") as unknown as Mock<EmitForTests>;
  await expect
    .poll(async () => ({
      connected: client["_socket"].connected,
      userId: (await client["_localPromise"]).identity.userId,
    }))
    .toStrictEqual({ connected: online, userId });
  const local = await client["_localPromise"];

  return {
    client,
    get doc() {
      // Return our cached reference (matches what the client has)
      return cachedDoc;
    },
    reqSpy,
    holdPresenceUpdates: () => {
      const queued: (() => void)[] = [];
      reqSpy.mockImplementation((event, payload, ack) => {
        if (event === "presence") {
          queued.push(() => sendToServer(event, payload, ack));
        } else {
          sendToServer(event, payload, ack);
        }
      });
      return {
        pending: () => queued.length,
        releaseNext: () => queued.shift()?.(),
        restore: () => {
          reqSpy.mockImplementation(sendToServer);
          for (const send of queued.splice(0)) send();
        },
      };
    },
    loadDoc: async ({ createIfMissing } = { createIfMissing: true }) => {
      if (cleanup) {
        throw new Error("Doc already loaded. Call unLoadDoc() first.");
      }
      await new Promise<void>((resolve, reject) => {
        const observer = client.getDocObserver({
          type: "test",
          id: docId,
          createIfMissing,
        });
        const handleResult = () => {
          const result = observer.getSnapshot();
          // An offline client keeps its connection error and still gets its
          // local document.
          if ((!online || result.status === "success") && result.data) {
            cachedDoc = result.data.doc;
            resolve();
            return;
          }
          if (online && result.status === "error") reject(result.error);
        };
        cleanup = observer.subscribe(handleResult);
        handleResult();
      });
    },
    unLoadDoc: () => {
      if (cleanup) {
        cleanup();
        cleanup = undefined;
        cachedDoc = undefined; // Clear reference immediately
      }
    },
    addChild: (text: string) => {
      if (!cachedDoc) throw new Error("Doc not loaded");
      const child = cachedDoc.createNode(ChildNode);
      child.state.value.set(text);
      cachedDoc.root.append(child);
    },
    addChildSkippingUndo: (text: string) => {
      if (!cachedDoc) throw new Error("Doc not loaded");
      const doc = cachedDoc;
      doc.forceCommit(
        () => {
          const child = doc.createNode(ChildNode);
          child.state.value.set(text);
          doc.root.append(child);
        },
        { skipUndo: true },
      );
    },
    assertIDBDoc: async (expected?: { doc: string[]; ops: string[] }) => {
      await expect
        .poll(async () => {
          if (!local) {
            throw new Error("Client has no local provider configured");
          }

          const { stored, pending } = await readStoredCopy(client, docId);

          if (!expected) {
            expect(stored).toBeUndefined();
            expect(pending).toStrictEqual([]);
            return true;
          }

          if (!stored) {
            throw new Error(
              `Document ${docId} not found in IndexedDB for user ${userId}`,
            );
          }

          const deserializedDoc = stored.doc;

          const actualDocChildren: string[] = [];
          deserializedDoc.root.children().forEach((child) => {
            const typedChild = child as unknown as DocNode<typeof ChildNode>;
            actualDocChildren.push(typedChild.state.value.get());
          });

          const opsChildren: string[] = [];
          const decode = isCrdt() ? decodeCrdt : decodeOrdered;

          for (const batch of pending) {
            for (const operations of batch) {
              const [, statePatch] = decode(operations);
              for (const nodeState of statePatch.values()) {
                const value = nodeState.value;
                if (typeof value === "string") opsChildren.push(value);
              }
            }
          }

          expect({ doc: actualDocChildren, ops: opsChildren }).toStrictEqual(
            expected,
          );
          return true;
        })
        .toBe(true);
    },
    assertMemoryDoc: async (expectedChildren) => {
      await expect
        .poll(() => {
          if (!expectedChildren) {
            expect(cachedDoc).toBeUndefined();
            return true;
          }

          if (!cachedDoc)
            throw new Error("Doc not loaded - cannot assert memory doc");

          const actualChildren: string[] = [];
          cachedDoc.root.children().forEach((child) => {
            const typedChild = child as unknown as DocNode<typeof ChildNode>;
            actualChildren.push(typedChild.state.value.get());
          });

          expect(actualChildren).toStrictEqual(expectedChildren);
          return true;
        })
        .toBe(true);
    },
    assertCanUndo: async (expected: boolean) => {
      await expect
        .poll(() => {
          if (!cachedDoc) throw new Error("Doc not loaded");
          return cachedDoc.undoManager.canUndo();
        })
        .toBe(expected);
    },
    storedClock: async () => {
      const { stored } = await readStoredCopy(client, docId);
      return stored?.clock;
    },
    disconnect: () => {
      api.disconnect();
    },
    connect: () => {
      api.connect();
    },
    recordSyncs: () => {
      const syncs: SyncSummary[] = [];
      reqSpy.mockImplementation((event, payload, ack) => {
        if (event !== "sync") {
          sendToServer(event, payload, ack);
          return;
        }
        sendToServer(event, payload, (response) => {
          syncs.push({
            sentDoc: (payload.serializedDoc ?? null) !== null,
            ...summarizeResponse(response),
          });
          ack?.(response);
        });
      });
      return syncs;
    },
    holdNextSyncRequest: (stage = "request") => {
      let markCaptured!: () => void;
      const captured = new Promise<void>((resolve) => {
        markCaptured = resolve;
      });
      let held: (() => void) | undefined;
      let alreadyHeld = false;
      const release = () => {
        const send = held;
        held = undefined;
        send?.();
      };
      reqSpy.mockImplementation((event, payload, ack) => {
        if (event !== "sync" || alreadyHeld) {
          sendToServer(event, payload, ack);
          return;
        }
        alreadyHeld = true;
        if (stage === "response") {
          sendToServer(event, payload, (response) => {
            held = () => ack?.(response);
            markCaptured();
          });
        } else {
          held = () => sendToServer(event, payload, ack);
          markCaptured();
        }
      });
      return {
        captured,
        release,
        restore: () => {
          release();
          // `reqSpy` belongs to these utils, not to this helper: go back to
          // passing requests through and keep recording them.
          reqSpy.mockImplementation(sendToServer);
        },
      };
    },
  };
};

export const hasStoredDeletion = async (
  { client }: ClientUtils,
  docId: string,
) => {
  const { provider } = await client["_localPromise"];
  return provider.transaction("readonly", (ctx) => ctx.isDeleted({ docId }));
};

export const emptyIDB = { doc: [], ops: [] };

/**
 * What a client stores of a document, as a reload reads it: the snapshot with
 * the server batches stored after it, and the local batches still pending.
 */
export const readStoredCopy = async <
  D extends object,
  S extends object,
  O extends object,
>(
  client: DocSyncClient<D, S, O>,
  docId: string,
) => {
  const { provider } = await client["_localPromise"];
  const [snapshot, serverBatches, pending] = await provider.transaction(
    "readonly",
    (ctx) =>
      Promise.all([
        ctx.getSerializedDoc({ docId }),
        ctx.getServerOperations({ docId }),
        ctx.getOperations({ docId }),
      ]),
  );
  const pendingOperations = pending.map((batch) => batch.operations);
  if (!snapshot) {
    return { stored: undefined, serverBatches: 0, pending: pendingOperations };
  }
  const binding = client["_docBinding"];
  const doc = binding.deserialize(snapshot.serializedDoc, docId);
  for (const batch of serverBatches) {
    for (const operations of batch.operations) {
      binding.applyOperations(doc, operations);
    }
  }
  const clock = serverBatches.at(-1)?.clock ?? snapshot.clock;
  return {
    stored: { doc, clock },
    serverBatches: serverBatches.length,
    pending: pendingOperations,
  };
};

/** One commit per text, so each text is one operation on the server. */
export const commitEdits = (device: ClientUtils, texts: string[]): void => {
  for (const text of texts) {
    device.addChild(text);
    device.doc?.forceCommit();
  }
};

/** Run another client's download after the initial load read has finished. */
export const afterInitialLocalRead = async (
  client: ClientUtils,
  callback: () => Promise<void>,
) => {
  const { provider } = await client.client["_localPromise"];
  const transaction = provider.transaction.bind(provider);
  let intercepted = false;
  const assertBeforeRequest = () => {
    expect(
      client.reqSpy.mock.calls.filter(([event]) => event === "sync"),
    ).toHaveLength(0);
  };
  const spy = vi
    .spyOn(provider, "transaction")
    .mockImplementation(async (mode, fn) => {
      const result = await transaction(mode, fn);
      if (mode === "readwrite" && !intercepted) {
        // A later reconciliation also uses readwrite. Do not silently pause it
        // instead if the initial load ever switches to a readonly transaction.
        assertBeforeRequest();
        intercepted = true;
        // The real transaction is already closed, so the other client can write.
        await callback();
      }
      return result;
    });
  return () => {
    spy.mockRestore();
    expect(intercepted).toBe(true);
  };
};

export const runWorkerClient = async (input: {
  token: string;
  docId: string;
  offline?: boolean;
  edit?: string;
}) => {
  const worker = new Worker(new URL("./client.worker.ts", import.meta.url), {
    type: "module",
  });
  try {
    const result = new Promise<unknown>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<unknown>) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(event.message));
    });
    worker.postMessage({
      ...input,
      mode: inject("mode"),
      serverUrl: `ws://localhost:${inject("testServerPort")}`,
    });
    return await result;
  } finally {
    worker.terminate();
  }
};

/**
 * The order of `children`, which several devices added at once, in `device`.
 * In ordered() it is the one of `children`, as the server got them. In crdt() it
 * is the one of their sessions, which are random: the other devices must end
 * with the same.
 */
export async function orderIn(device: ClientUtils, children: string[]) {
  if (!isCrdt()) {
    await device.assertMemoryDoc(children);
    return children;
  }
  let order: string[] = [];
  await expect
    .poll(() => {
      order = [];
      device.doc!.root.children().forEach((child) => {
        if (child.is(ChildNode)) order.push(child.state.value.get());
      });
      return order.toSorted();
    })
    .toStrictEqual(children.toSorted());
  return order;
}
