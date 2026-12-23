import { seedMetadata, readMetadata } from "../../metadataUtils.js";
import { vi, onTestFinished, type Mock } from "vitest";
import {
  DocSyncClient,
  indexedDBProvider,
  type QueryResult,
  type DocData,
  type ClientConfig,
  type Identity,
  type GetDocArgs,
} from "@docukit/docsync/client";
import { type Operations, defineNode } from "@docukit/docnode";

// ============================================================================
// Node Definitions
// ============================================================================

export const TestNode = defineNode({ type: "test" });
export const ChildNode = defineNode({ type: "child" });

// ============================================================================
// Config Factories
// ============================================================================

export const docConfigs = [
  { type: "test", extensions: [{ nodes: [TestNode, ChildNode] }] },
];

export const cacheLocalIdentity = (userId: string) => seedMetadata(userId);
export const clearCachedLocalIdentity = () => seedMetadata();
export const readCachedLocalIdentity = () => readMetadata("userId");

const createValidConfig = (): ClientConfig => ({
  server: {
    url: "ws://localhost:8081",
    auth: { mode: "token", getToken: () => "test-token" },
  },
  docConfigs,
  local: { provider: indexedDBProvider },
});

// ============================================================================
// Client Factory
// ============================================================================

const createTestClient = (config: ClientConfig) => {
  const client = new DocSyncClient(config);
  // Keep construction synchronous, but finish initialization before the next
  // test clears identity storage. Otherwise a late write could contaminate it.
  onTestFinished(async () => {
    await client["_localPromise"];
  });
  return client;
};

export const createClient = () => createTestClient(createValidConfig());

// ============================================================================
// Test Helpers
// ============================================================================

type DocCallback = Mock<(result: QueryResult<DocData | undefined>) => void>;

export const createCallback = () => vi.fn() as DocCallback;

export const subscribeToDoc = <T extends GetDocArgs>(
  client: DocSyncClient,
  args: T,
  onChange: (
    result: QueryResult<
      T extends { createIfMissing: true } ? DocData : DocData | undefined
    >,
  ) => void,
): (() => void) => {
  const observer = client.getDocObserver(args);
  const notify = () => onChange(observer.getSnapshot());
  const unsubscribe = observer.subscribe(notify);
  notify();
  return unsubscribe;
};

/** The operations of another client that adds a child to the document. */
export const createRemoteEdit = (client: DocSyncClient, docId: string) => {
  const doc = client["_docTypes"].create("test", docId);
  const edits: Operations[] = [];
  doc.onChange(({ operations }) => {
    edits.push(operations);
  });
  doc.root.append(doc.createNode(ChildNode));
  doc.forceCommit();
  const [edit] = edits;
  if (!edit) throw new Error("Expected an operation");
  return edit;
};

/**
 * Extracts the successful result from a callback mock.
 */
export const getSuccessData = (callback: DocCallback) =>
  callback.mock.calls.find((c) => c[0].status === "success" && c[0].data)?.[0]
    ?.data;

/**
 * Extracts the error result from a callback mock.
 */
export const getErrorResult = (callback: DocCallback) =>
  callback.mock.calls.find((c) => c[0].status === "error")?.[0];

/**
 * Creates a provider that throws on transaction.
 */
export const createFailingProvider = (errorMessage: string) => {
  return (_identity: Identity) => ({
    // eslint-disable-next-line @typescript-eslint/require-await -- sync implementation of async interface
    async transaction() {
      throw new Error(errorMessage);
    },
  });
};

/**
 * Creates a client with a custom provider class.
 */
export const createClientWithProvider = async (
  ProviderClass: ClientConfig["local"]["provider"],
  localUserId?: string,
) => {
  if (localUserId !== undefined) {
    await cacheLocalIdentity(localUserId);
  }

  return new DocSyncClient({
    server: {
      url: "ws://localhost:8081",
      auth: { mode: "token", getToken: () => "test-token" },
    },
    docConfigs,
    local: { provider: ProviderClass },
  });
};
