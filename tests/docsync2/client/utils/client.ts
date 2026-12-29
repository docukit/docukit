import type { QueryClient } from "@tanstack/query-core";
import {
  DocSyncClient,
  indexedDBProvider,
  type ClientConfig,
  type ClientProvider,
  type DocBinding,
} from "@docukit/docsync2/client";
import { DocNodeBinding } from "@docukit/docsync2/docnode";
import {
  defineNode,
  type Doc,
  type UndoManagerConfig,
  type JsonDoc,
  type Operations,
  ordered,
} from "@docukit/docnode";
import { inject } from "vitest";
import { createTestDocArgs, generateTestUserId } from "./generators.js";

export const TestNode = defineNode({ type: "test" });

declare global {
  var __DOCSYNC2_TEST_SERVER_PORT__: number | undefined;
  var __TEST_SERVER_PORT__: number | undefined;
}

const getTestServerUrl = () => {
  const port: number | undefined =
    inject("docsync2TestServerPort") ??
    globalThis.__DOCSYNC2_TEST_SERVER_PORT__;
  if (port === undefined) throw new Error("Missing DocSync2 test server port");

  return `ws://localhost:${port}`;
};

export const createTestDocSyncClient = <
  D extends object,
  S extends object,
  O extends object,
>(
  docBinding: DocBinding<D, S, O>,
  options?: { timing?: ClientConfig<D, S, O>["timing"]; userId?: string },
) => {
  const userId = options?.userId ?? generateTestUserId();
  localStorage.removeItem("docsync:localUserId");
  const identity = { userId };
  const provider: ClientProvider<S, O> = indexedDBProvider(identity);
  const docSync = new DocSyncClient({
    docBinding,
    server: {
      url: getTestServerUrl(),
      auth: { mode: "token", getToken: () => `test-token-${userId}` },
    },
    local: { provider: () => provider },
    ...(options?.timing ? { timing: options.timing } : {}),
  });
  const queryClient = docSync["_queryClient"];

  return { queryClient, docSync, provider };
};

export type TestClient = {
  queryClient: QueryClient;
  docSync: DocSyncClient<Doc, JsonDoc, Operations>;
  docBinding: DocBinding<Doc, JsonDoc, Operations>;
  docArgs: ReturnType<typeof createTestDocArgs>;
  provider: ClientProvider<JsonDoc, Operations>;
};

export const createTestClient = (options?: {
  undoManager?: UndoManagerConfig;
  timing?: ClientConfig<Doc, JsonDoc, Operations>["timing"];
  userId?: string;
}): TestClient => {
  const docArgs = createTestDocArgs();
  const binding = DocNodeBinding([
    {
      type: docArgs.type,
      mode: ordered(),
      extensions: [{ nodes: [TestNode] }],
      ...(options?.undoManager ? { undoManager: options.undoManager } : {}),
    },
  ]);
  const { queryClient, docSync, provider } = createTestDocSyncClient(
    binding,
    options,
  );

  return { queryClient, docSync, docBinding: binding, docArgs, provider };
};
