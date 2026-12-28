import { seedMetadata, readMetadata } from "../../metadataUtils.js";
/* eslint-disable @typescript-eslint/no-empty-object-type */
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
import { DocNodeBinding } from "@docukit/docsync/docnode";
import {
  type Doc,
  type JsonDoc,
  type Operations,
  defineNode,
} from "@docukit/docnode";
import { testMode } from "../../../utils/mode.js";

// ============================================================================
// Node Definitions
// ============================================================================

export const TestNode = defineNode({ type: "test" });
export const ChildNode = defineNode({ type: "child" });

// ============================================================================
// Config Factories
// ============================================================================

/**
 * Helper to create a ClientConfig with type inference and excess property checking.
 *
 * Using this wrapper forces inline object literals, which enables TypeScript's
 * excess property checking - catching typos and invalid properties at compile time.
 */
const createClientConfig = <D extends {}, S extends {}, O extends {}>(
  config: ClientConfig<D, S, O>,
): ClientConfig<D, S, O> => config;

const createDocBinding = () =>
  DocNodeBinding([
    {
      type: "test",
      mode: testMode(),
      extensions: [{ nodes: [TestNode, ChildNode] }],
    },
  ]);

export const cacheLocalIdentity = (userId: string) => seedMetadata(userId);
export const clearCachedLocalIdentity = () => seedMetadata();
export const readCachedLocalIdentity = () => readMetadata("userId");

const createValidConfig = () =>
  createClientConfig({
    server: {
      url: "ws://localhost:8081",
      auth: { mode: "token", getToken: () => "test-token" },
    },
    docBinding: createDocBinding(),
    local: { provider: indexedDBProvider },
  });

// ============================================================================
// Client Factory
// ============================================================================

const createTestClient = (config: ReturnType<typeof createValidConfig>) => {
  const client = new DocSyncClient(config);
  // Keep construction synchronous, but finish initialization before the next
  // test clears identity storage. Otherwise a late write could contaminate it.
  onTestFinished(async () => {
    await client["_localPromise"];
  });
  return client;
};

export const createClient = () => createTestClient(createValidConfig());

/**
 * Creates a client with a spy on docBinding.dispose.
 * Useful for testing that listeners are properly cleaned up.
 */
export const createClientWithDisposeSpy = () => {
  const docBinding = createDocBinding();
  const disposeSpy = vi.spyOn(docBinding, "dispose");

  const config = createClientConfig({
    server: {
      url: "ws://localhost:8081",
      auth: { mode: "token", getToken: () => "test-token" },
    },
    docBinding,
    local: { provider: indexedDBProvider },
  });

  const client = createTestClient(config);
  return { client, disposeSpy };
};

// ============================================================================
// Test Helpers
// ============================================================================

type DocCallback = Mock<
  (result: QueryResult<DocData<Doc> | undefined>) => void
>;

export const createCallback = () => vi.fn() as DocCallback;

export const subscribeToDoc = <
  D extends object,
  S extends object,
  O extends object,
  T extends GetDocArgs,
>(
  client: DocSyncClient<D, S, O>,
  args: T,
  onChange: (
    result: QueryResult<
      T extends { createIfMissing: true } ? DocData<D> : DocData<D> | undefined
    >,
  ) => void,
): (() => void) => {
  const observer = client.getDocObserver(args);
  const notify = () => onChange(observer.getSnapshot());
  const unsubscribe = observer.subscribe(notify);
  notify();
  return unsubscribe;
};

/**
 * Extracts the successful result from a callback mock.
 */
export const getSuccessData = (callback: DocCallback) => {
  for (const [result] of callback.mock.calls) {
    if (result.status === "success" && result.data?.doc) return result.data;
  }
};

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
  ProviderClass: ClientConfig<Doc, JsonDoc, Operations>["local"]["provider"],
  localUserId?: string,
) => {
  if (localUserId !== undefined) {
    await cacheLocalIdentity(localUserId);
  }

  const config = createClientConfig({
    server: {
      url: "ws://localhost:8081",
      auth: { mode: "token", getToken: () => "test-token" },
    },
    docBinding: createDocBinding(),
    local: { provider: ProviderClass },
  });
  return new DocSyncClient(config);
};
