/**
 * Vitest globalSetup for integration tests.
 * Starts a DocSyncServer with inMemoryServerProvider before browser tests run.
 *
 * Uses @docukit/docsync/server (inMemoryServerProvider) to avoid loading PostgresProvider which requires DB env vars.
 */
import { DocNodeBinding } from "@docukit/docsync/docnode";
import { docConfigOf } from "./docConfig.js";
import type {} from "./serverRegistry.js";
import type { ModeName } from "../../utils/modes.js";
import {
  DocSyncServer,
  inMemoryServerProvider,
  type ServerProvider,
} from "@docukit/docsync/server";
import type { JsonDoc, Operations } from "@docukit/docnode";
import type { TestProject } from "vitest/node";
import { createServer } from "node:net";

const PREFERRED_PORT = 8082;

declare module "vitest" {
  export interface ProvidedContext {
    testServerPort: number;
  }
}

// Extend globalThis to include test server port
declare global {
  var __TEST_SERVER_PORT__: number | undefined;
}

type Provider = ServerProvider<JsonDoc, Operations>;

/**
 * In-memory provider that can lose one document, like a server whose copy
 * expired or was wiped while clients kept theirs.
 */
const createForgetfulProvider = () => {
  const base: Provider = inMemoryServerProvider();
  const replacements = new Map<string, Provider>();
  const provider: Provider = {
    transaction: (options, callback) => {
      const [id] = options.docIds;
      if (!id || options.docIds.length !== 1)
        throw new Error("Expected one test document");
      return (replacements.get(id) ?? base).transaction(options, callback);
    },
  };
  const forgetDoc = (docId: string) => {
    replacements.set(docId, inMemoryServerProvider());
  };
  const editDuringDeletion = async (
    server: DocSyncServer,
    docId: string,
    operations: Operations[],
  ) => {
    const deletedId = `deleted-with-${docId}`;
    const inner: Provider = inMemoryServerProvider();
    replacements.set(deletedId, {
      transaction: (options, callback) =>
        inner.transaction(options, (ctx) =>
          callback({
            ...ctx,
            prepareDeletion: async ({ docIds }) => {
              await provider.transaction(
                { mode: "readwrite", docIds: [docId] },
                (ctx) => ctx.saveOperations({ docId, operations }),
              );
              return { allowed: docIds, changed: [docId] };
            },
          }),
        ),
    });
    await server.deleteDocs({ docIds: [deletedId], userId: "test-job" });
  };
  return { provider, forgetDoc, editDuringDeletion };
};

/**
 * Find an available port starting from the preferred port.
 */
async function findAvailablePort(startPort: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        // Port is in use, try next one
        resolve(findAvailablePort(startPort + 1));
      } else {
        reject(err);
      }
    });
    server.listen(startPort, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/**
 * Test token format: "test-token-{userId}"
 * This allows tests to authenticate as different users.
 */
const parseTestToken = (token: string): string | undefined => {
  const prefix = "test-token-";
  if (!token.startsWith(prefix)) return undefined;
  return token.slice(prefix.length);
};

const createTestServer = (
  mode: ModeName,
  port: number,
  provider: Provider,
  revokedUsers?: Set<string>,
) =>
  new DocSyncServer({
    docBinding: DocNodeBinding([docConfigOf(mode)]),
    port,
    provider,
    authenticate: ({ token }) => {
      if (!token) return undefined;
      const userId = parseTestToken(token);
      if (!userId) return undefined;
      return { userId };
    },
    ...(revokedUsers && {
      authorize: async ({ userId }) => {
        await Promise.resolve();
        return !revokedUsers.has(userId);
      },
    }),
  });

const createOwnServers = (mode: ModeName) => {
  const servers = new Map<
    number,
    { server: DocSyncServer; provider: Provider; revokedUsers: Set<string> }
  >();
  const start = async (storageOf?: number) => {
    // The two modes run at the same time: a shared range would let both take
    // the same free port.
    const port = await findAvailablePort(
      PREFERRED_PORT + (mode === "crdt" ? 200 : 100),
    );
    const provider: Provider =
      servers.get(storageOf ?? 0)?.provider ?? inMemoryServerProvider();
    const revokedUsers = new Set<string>();
    const server = createTestServer(mode, port, provider, revokedUsers);
    servers.set(port, { server, provider, revokedUsers });
    return port;
  };
  const restart = async (port: number) => {
    const own = servers.get(port);
    if (!own) throw new Error(`No test server on port ${port}`);
    await own.server.close();
    own.server = createTestServer(mode, port, own.provider, own.revokedUsers);
  };
  const revoke = (port: number, userId: string) => {
    servers.get(port)?.revokedUsers.add(userId);
  };
  const stop = async (port: number) => {
    await servers.get(port)?.server.close();
    servers.delete(port);
  };
  const stopAll = () => Promise.all([...servers.keys()].map(stop));
  return { start, restart, revoke, stop, stopAll };
};

export async function setup(project: TestProject) {
  // Find an available port
  const serverPort = await findAvailablePort(PREFERRED_PORT);

  const { provider, forgetDoc, editDuringDeletion } = createForgetfulProvider();
  const { mode } = project.getProvidedContext();
  const server = createTestServer(mode, serverPort, provider);
  const { stopAll, ...ownServers } = createOwnServers(mode);

  const deleteDoc = async (docId: string) => {
    const result = await server.deleteDocs({
      docIds: [docId],
      userId: "test-job",
    });
    if (!result.deleted.includes(docId))
      throw new Error("Test deletion failed");
  };
  globalThis.__DOCSYNC_SERVERS__ ??= new Map();
  globalThis.__DOCSYNC_SERVERS__.set(mode, {
    deleteDoc,
    forgetDoc,
    editDuringDeletion: (docId, operations) =>
      editDuringDeletion(server, docId, operations),
    ownServers,
  });
  // Give the server a short moment to finish binding before browser workers connect.
  await new Promise((resolve) => setTimeout(resolve, 10));
  console.log(`✅ Test server ready on port ${serverPort}\n`);

  // Store the port in globalThis so tests can access it
  globalThis.__TEST_SERVER_PORT__ = serverPort;
  project.provide("testServerPort", serverPort);

  return async () => {
    globalThis.__DOCSYNC_SERVERS__?.delete(mode);
    await stopAll();
    await server.close();
    console.log("✅ Test server stopped\n");
  };
}
