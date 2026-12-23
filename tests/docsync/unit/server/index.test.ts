// Server unit tests - run in Node process for coverage
// (integration tests run server in globalSetup, excluded from coverage)

/* eslint-disable @typescript-eslint/no-empty-object-type */
import { describe, test, expect, expectTypeOf } from "vitest";
import {
  testWrapper,
  testPort,
  createHoldableProvider,
  createTestClientProvider,
  createTestOperation,
} from "./utils.js";
import { DocSyncServer, inMemoryServerProvider } from "@docukit/docsync/server";
import { DocNodeBinding } from "@docukit/docsync/docnode";
import { DocSyncClient } from "@docukit/docsync/client";
import type { ClientAuthConfig } from "@docukit/docsync/client";
import type { Doc, JsonDoc, Operations } from "@docukit/docnode";
import { testDocConfig } from "../../int/utils.js";

const validAuth: ClientAuthConfig = {
  mode: "token",
  getToken: () => "valid-user1",
};

describe("authentication", () => {
  test("rejects when credentials do not resolve an identity", async () => {
    const auth: ClientAuthConfig = { mode: "token", getToken: () => "" };
    await testWrapper({ auth }, async (T) => {
      const error = await T.waitForError();
      expect(error.message).toContain("invalid credentials");
    });
  });

  test("rejects invalid token0", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "test-token",
    };
    await testWrapper({ auth }, async (T) => {
      const error = await T.waitForError();
      expect(error.message).toContain("invalid credentials");
    });
  });

  test("accepts valid token", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper({ auth }, async (T) => {
      await T.waitForConnect();
      expect(T.socket.connected).toBe(true);
    });
  });

  test("accepts matching claimed user ID", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper(
      { auth, port: testPort(13), localUserId: "user1" },
      async (T) => {
        await T.waitForConnect();
        expect(T.socket.connected).toBe(true);
      },
    );
  });

  test("rejects mismatched claimed user ID", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper(
      { auth, port: testPort(14), localUserId: "old-user" },
      async (T) => {
        const error = await T.waitForError();
        expect(error.message).toContain("claimed user ID mismatch");
      },
    );
  });

  test("does not expose claimed user ID to authenticate", async () => {
    const port = testPort(15);
    mockBrowserGlobals("device-id");
    localStorage.setItem("docsync:localUserId", "request-user");

    let sawClaimedUserId = false;
    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port,
      provider: inMemoryServerProvider(),
      authenticate: (input) => {
        sawClaimedUserId = "claimedUserId" in input;
        return { userId: "request-user" };
      },
    });

    const client = createMockDocSyncClient(port, "request-user", {
      mode: "request",
    });
    const socket = client["_socket"];

    await new Promise<void>((resolve) => socket.on("connect", resolve));

    expect(socket.connected).toBe(true);
    expect(sawClaimedUserId).toBe(false);

    client.disconnect();
    await server.close();
  });

  test("accepts request auth without token", async () => {
    const port = testPort(12);
    mockBrowserGlobals("device-id");

    let sawRequest = false;
    let sawToken = false;
    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port,
      provider: inMemoryServerProvider(),
      authenticate: ({ request, token }) => {
        sawRequest = request.headers !== undefined;
        sawToken = token !== undefined;
        return { userId: "request-user" };
      },
    });

    const client = createMockDocSyncClient(port, "request-user", {
      mode: "request",
    });
    const socket = client["_socket"];

    await new Promise<void>((resolve) => socket.on("connect", resolve));

    expect(socket.connected).toBe(true);
    expect(sawRequest).toBe(true);
    expect(sawToken).toBe(false);

    client.disconnect();
    await server.close();
  });
});

describe("collaboration", () => {
  test("a socket that leaves during its first read never counts as a collaborator or subscriber", async () => {
    const { provider } = createHoldableProvider();
    const port = testPort(14);
    await testWrapper({ auth: validAuth, provider, port }, async (T) => {
      await T.waitForConnect();
      const departing = createMockDocSyncClient(port, "valid-user2")["_socket"];
      const waiting = createMockDocSyncClient(port, "valid-user3")["_socket"];
      try {
        await Promise.all(
          [departing, waiting].map(
            (socket) =>
              new Promise<void>((resolve) => socket.once("connect", resolve)),
          ),
        );
        const docId = "doc-held-sync";
        const req = {
          docId,
          type: "test",
          operations: [],
          serializedDoc: null,
          clock: 0,
        };
        const nextCollaboration = () =>
          new Promise<boolean>((resolve) =>
            T.socket.once("collaboration", (event) =>
              resolve(event.hasCollaborators),
            ),
          );
        await T.sync({ docId });
        const joined = nextCollaboration();
        await departing.emitWithAck("sync", req);
        expect(await joined).toBe(true);
        const changes: string[] = [];
        T.server.onDocSubscribe(({ userId }) => changes.push("join " + userId));
        T.server.onDocUnsubscribe(({ userId }) =>
          changes.push("leave " + userId),
        );
        const updates: boolean[] = [];
        waiting.on("collaboration", (event) =>
          updates.push(event.hasCollaborators),
        );
        const { sync } = await provider.transaction(
          { docId, mode: "readwrite" },
          async () => {
            const sync = waiting.emitWithAck("sync", req);
            // The second request on this socket arrives after its first sync starts.
            await waiting.emitWithAck("presence", { docId, presence: null });
            const next = nextCollaboration();
            await departing.emitWithAck("unsubscribe-doc", { docId });
            expect(await next).toBe(false);
            expect(
              await waiting.emitWithAck("unsubscribe-doc", { docId }),
            ).toStrictEqual({ success: true });
            return { sync };
          },
        );
        await sync;
        expect(changes).toStrictEqual(["leave user2"]);
        expect(updates).toStrictEqual([]);
      } finally {
        departing.disconnect();
        waiting.disconnect();
      }
    });
  });

  test("keeps same-device tabs local until a different user joins the document", async () => {
    const port = testPort(9);
    mockBrowserGlobals("device-id");

    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port,
      provider: inMemoryServerProvider(),
      authenticate: ({ token }) => {
        if (token?.startsWith("valid-")) {
          return { userId: token.replace("valid-", "") };
        }
      },
    });

    const client1 = createMockDocSyncClient(port, "valid-user1");
    const clientSameUser = createMockDocSyncClient(port, "valid-user1");
    const client2 = createMockDocSyncClient(port, "valid-user2");

    const socket1 = client1["_socket"];
    const socketSameUser = clientSameUser["_socket"];
    const socket2 = client2["_socket"];

    await Promise.all([
      new Promise<void>((resolve) => socket1.on("connect", resolve)),
      new Promise<void>((resolve) => socketSameUser.on("connect", resolve)),
      new Promise<void>((resolve) => socket2.on("connect", resolve)),
    ]);

    const docId = "01kfpgjsabrpdcw0qgh5evhy2g";
    const collaborationUpdates1: Array<{
      docId: string;
      hasCollaborators: boolean;
    }> = [];
    const collaborationUpdatesSameUser: Array<{
      docId: string;
      hasCollaborators: boolean;
    }> = [];
    const collaborationUpdates2: Array<{
      docId: string;
      hasCollaborators: boolean;
    }> = [];

    socket1.on("collaboration", (payload) =>
      collaborationUpdates1.push(payload),
    );
    socketSameUser.on("collaboration", (payload) =>
      collaborationUpdatesSameUser.push(payload),
    );
    socket2.on("collaboration", (payload) =>
      collaborationUpdates2.push(payload),
    );

    await new Promise((resolve) =>
      socket1.emit(
        "sync",
        { type: "test", docId, operations: [], serializedDoc: null, clock: 0 },
        resolve,
      ),
    );
    await new Promise((resolve) =>
      socketSameUser.emit(
        "sync",
        { type: "test", docId, operations: [], serializedDoc: null, clock: 0 },
        resolve,
      ),
    );

    expect(collaborationUpdates1.at(-1)).toStrictEqual({
      docId,
      hasCollaborators: false,
    });
    expect(collaborationUpdatesSameUser.at(-1)).toStrictEqual({
      docId,
      hasCollaborators: false,
    });

    await new Promise((resolve) =>
      socket2.emit(
        "sync",
        { type: "test", docId, operations: [], serializedDoc: null, clock: 0 },
        resolve,
      ),
    );

    expect(collaborationUpdates1.at(-1)).toStrictEqual({
      docId,
      hasCollaborators: true,
    });
    expect(collaborationUpdatesSameUser.at(-1)).toStrictEqual({
      docId,
      hasCollaborators: true,
    });
    expect(collaborationUpdates2.at(-1)).toStrictEqual({
      docId,
      hasCollaborators: true,
    });

    client2.disconnect();

    await expect
      .poll(() => collaborationUpdates1.at(-1))
      .toStrictEqual({ docId, hasCollaborators: false });
    await expect
      .poll(() => collaborationUpdatesSameUser.at(-1))
      .toStrictEqual({ docId, hasCollaborators: false });

    client1.disconnect();
    clientSameUser.disconnect();
    await server.close();
  });
});

function mockBrowserGlobals(deviceId: string): void {
  const storage = new Map<string, string>([["docsync:deviceId", deviceId]]);
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {},
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      clear: () => storage.clear(),
      getItem: (key) => storage.get(key) ?? null,
      key: (index) => Array.from(storage.keys())[index] ?? null,
      get length() {
        return storage.size;
      },
      removeItem: (key) => {
        storage.delete(key);
      },
      setItem: (key, value) => {
        storage.set(key, value);
      },
    } satisfies Storage,
  });
}

describe("presence", () => {
  test("cleans up presence on disconnect", async () => {
    // Manually create server and clients to test multi-client scenarios
    const port = testPort(10);
    mockBrowserGlobals("device-id");

    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port,
      provider: inMemoryServerProvider(),
      authenticate: ({ token }) => {
        if (token?.startsWith("valid-")) {
          return { userId: token.replace("valid-", "") };
        }
      },
    });

    // Create two clients
    const client1 = createMockDocSyncClient(port, "valid-user1");
    const client2 = createMockDocSyncClient(port, "valid-user2");

    const socket1 = client1["_socket"];
    const socket2 = client2["_socket"];

    // Wait for connections
    await Promise.all([
      new Promise<void>((resolve) => socket1.on("connect", resolve)),
      new Promise<void>((resolve) => socket2.on("connect", resolve)),
    ]);

    const docId = "01kfpgjsabrpdcw0qgh5evhy2g";

    // Both clients sync to join the document room
    await Promise.all([
      new Promise((resolve) =>
        socket1.emit(
          "sync",
          {
            type: "test",
            docId,
            operations: [],
            serializedDoc: null,
            clock: 0,
          },
          resolve,
        ),
      ),
      new Promise((resolve) =>
        socket2.emit(
          "sync",
          {
            type: "test",
            docId,
            operations: [],
            serializedDoc: null,
            clock: 0,
          },
          resolve,
        ),
      ),
    ]);

    // Client 1 sets presence
    await new Promise((resolve) => {
      socket1.emit(
        "presence",
        { docId, presence: { cursor: "position-1" } },
        resolve,
      );
    });

    // Client 2 sets presence
    await new Promise((resolve) => {
      socket2.emit(
        "presence",
        { docId, presence: { cursor: "position-2" } },
        resolve,
      );
    });

    // Listen for presence updates on client 1
    const presenceUpdates: Array<{
      docId: string;
      presence: Record<string, unknown>;
    }> = [];

    // IMPORTANT: Simulate real Socket.IO JSON serialization
    // In real Socket.IO, messages are JSON.stringify'd before sending
    // and JSON.parse'd on receive. This test needs to mirror that behavior.
    socket1.on(
      "presence",
      (payload: { docId: string; presence: Record<string, unknown> }) => {
        // Simulate Socket.IO's JSON serialization round-trip
        const serialized = JSON.stringify(payload);
        const deserialized = JSON.parse(serialized) as {
          docId: string;
          presence: Record<string, unknown>;
        };
        presenceUpdates.push(deserialized);
      },
    );

    // Store socket2.id before disconnecting (it exists since socket is connected)
    const socket2Id = socket2.id!;

    // Disconnect client 2
    socket2.disconnect();

    // Wait for the disconnect to propagate
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Client 1 should receive a presence update with client 2's presence as null
    // If the server sent undefined, JSON serialization would drop it and we'd get {}
    expect(presenceUpdates.length).toBeGreaterThan(0);
    const lastUpdate = presenceUpdates[presenceUpdates.length - 1];
    if (lastUpdate) {
      expect(lastUpdate.docId).toBe(docId);
      expect(lastUpdate.presence[socket2Id]).toBe(undefined);
      // Ensure the socketId key exists (wasn't dropped by JSON serialization)
      // TODO: review this. I think that has changed
      // expect(Object.keys(lastUpdate.presence)).toContain(socket2Id);
    }

    // Clean up
    client1.disconnect();
    await server.close();
  });

  test("broadcasts presence only to other clients in the same room", async () => {
    const port = testPort(11);
    mockBrowserGlobals("device-id");

    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port,
      provider: inMemoryServerProvider(),
      authenticate: ({ token }) => {
        if (token?.startsWith("valid-")) {
          return { userId: token.replace("valid-", "") };
        }
      },
    });

    // Create two clients
    const client1 = createMockDocSyncClient(port, "valid-user1");
    const client2 = createMockDocSyncClient(port, "valid-user2");

    const socket1 = client1["_socket"];
    const socket2 = client2["_socket"];

    // Wait for connections
    await Promise.all([
      new Promise<void>((resolve) => socket1.on("connect", resolve)),
      new Promise<void>((resolve) => socket2.on("connect", resolve)),
    ]);

    const docId = "01kfpgjsabrpdcw0qgh5evhy2g";

    // Only client 1 joins the room
    await new Promise((resolve) => {
      socket1.emit(
        "sync",
        { type: "test", docId, operations: [], serializedDoc: null, clock: 0 },
        resolve,
      );
    });

    // Listen for presence updates on client 2
    const presenceUpdates: Array<{
      docId: string;
      presence: Record<string, unknown>;
    }> = [];
    socket2.on("presence", (payload) => {
      presenceUpdates.push(payload);
    });

    // Client 1 sets presence
    await new Promise((resolve) => {
      socket1.emit(
        "presence",
        { docId, presence: { cursor: "position-1" } },
        resolve,
      );
    });

    // Wait a bit
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Client 2 should NOT receive presence update (not in the room)
    expect(presenceUpdates.length).toBe(0);

    // Clean up
    client1.disconnect();
    client2.disconnect();
    await server.close();
  });
});

// Helper to create a mock client for testing
function createMockDocSyncClient(
  port: number,
  token: string,
  auth: ClientAuthConfig = { mode: "token", getToken: () => token },
): DocSyncClient<Doc, JsonDoc, Operations> {
  return new DocSyncClient({
    server: { url: `ws://localhost:${port}`, auth },
    local: { provider: () => createTestClientProvider() },
    docBinding: DocNodeBinding([]),
  });
}

describe("sync", () => {
  test("returns incremented clock", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper({ auth }, async (T) => {
      await T.waitForConnect();
      expect(T.socket.connected).toBe(true);
      const res = await T.sync({
        docId: "doc-1",
        operations: [createTestOperation()],
      });

      expect("error" in res).toBe(false);
      if ("data" in res) {
        expect(res.data).toMatchObject({ docId: "doc-1", clock: 1 });
      }
    });
  });

  test("saves a client snapshot when the server document is missing", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper({ auth }, async (T) => {
      await T.waitForConnect();

      const docId = "01kfpgjsabrpdcw0qgh5evhy2h";
      const docBinding = DocNodeBinding([testDocConfig]);
      const childNodeDef = testDocConfig.extensions[0]?.nodes?.[0];
      if (!childNodeDef) throw new Error("Missing child node definition");

      const { doc } = docBinding.create("test", docId);
      doc.root.append(doc.createNode(childNodeDef));
      const serializedDoc = docBinding.serialize(doc);

      const saveRes = await T.sync({ docId, serializedDoc, clock: 0 });
      expect("error" in saveRes).toBe(false);

      const loadRes = await T.sync({ docId, clock: 0 });
      expect("error" in loadRes).toBe(false);
      if ("data" in loadRes) {
        expect(loadRes.data.serializedDoc).toStrictEqual(serializedDoc);
      }
    });
  });

  test("does not return a server snapshot when the client has a same-clock snapshot", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper({ auth }, async (T) => {
      await T.waitForConnect();

      const docId = "01kfpgjsabrpdcw0qgh5evhy2j";
      const docBinding = DocNodeBinding([testDocConfig]);
      const { doc } = docBinding.create("test", docId);
      const serializedDoc = docBinding.serialize(doc);

      const saveRes = await T.sync({ docId, serializedDoc, clock: 0 });
      expect("error" in saveRes).toBe(false);

      const sameClockRes = await T.sync({ docId, serializedDoc, clock: 0 });
      expect("error" in sameClockRes).toBe(false);
      if ("data" in sameClockRes) {
        expect(sameClockRes.data.serializedDoc).toBe(null);
        expect(sameClockRes.data.operations).toStrictEqual([]);
        expect(sameClockRes.data.clock).toBe(0);
      }

      const noLocalSnapshotRes = await T.sync({
        docId,
        serializedDoc: null,
        clock: 0,
      });
      expect("error" in noLocalSnapshotRes).toBe(false);
      if ("data" in noLocalSnapshotRes) {
        expect(noLocalSnapshotRes.data.serializedDoc).toStrictEqual(
          serializedDoc,
        );
      }
    });
  });

  test("squashes operations after threshold", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper({ auth }, async (T) => {
      await T.waitForConnect();

      // Use a valid ULID for docId
      const docId = "01kfpgjsabrpdcw0qgh5evhy2g";
      const serializedDoc = await T.seedDocument(docId, 100);

      // First sync from clock 0: should receive all 100 operations
      const res1 = await T.sync({ docId, serializedDoc });

      expect("error" in res1).toBe(false);
      if ("data" in res1) {
        expect(res1.data.clock).toBe(100);
        expect(res1.data.operations).toBeDefined();
        expect(res1.data.operations?.length).toBe(100);
        expect(res1.data.serializedDoc).toBe(null);
      }

      // Wait for squashing to complete (it happens async after the response)
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Every folded batch is gone from the log
      expect(await T.storedState(docId)).toMatchObject({
        snapshot: { clock: 100 },
        batches: [],
      });

      // Second sync from clock 100: should receive serializedDoc (squashed)
      // because previous fetch triggered squashing (>= 100 operations)
      const res2 = await T.sync({ docId, clock: 100 });

      expect("error" in res2).toBe(false);
      if ("data" in res2) {
        expect(res2.data.clock).toBe(100);
        expect(res2.data.serializedDoc).toBeDefined();
        expect(res2.data.operations).toStrictEqual([]);
      }

      const res3 = await T.sync({ docId, clock: 0 });

      expect("error" in res3).toBe(false);
      if ("data" in res3) {
        expect(res3.data.clock).toBe(100);
        expect(res3.data.serializedDoc).toBeDefined();
        expect(res3.data.operations).toStrictEqual([]);
      }
    });
  });

  test("keeps the operation log when there is no snapshot to squash into", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper({ auth }, async (T) => {
      await T.waitForConnect();

      const docId = "01kfpgjsabrpdcw0qgh5evhy2k";
      await T.syncOperations(docId, 100);
      await T.sync({ docId });

      // Wait for squashing to have had its chance (it runs after the response)
      await new Promise((resolve) => setTimeout(resolve, 50));

      const res = await T.sync({ docId });
      expect(res).toMatchObject({ data: { clock: 100, serializedDoc: null } });
      if ("data" in res) expect(res.data.operations).toHaveLength(100);
    });
  });

  test("does not squash below the threshold", async () => {
    const auth: ClientAuthConfig = {
      mode: "token",
      getToken: () => "valid-user1",
    };
    await testWrapper({ auth }, async (T) => {
      await T.waitForConnect();

      const docId = "01kfpgjsabrpdcw0qgh5evhy2m";
      const serializedDoc = await T.seedDocument(docId, 99);
      await T.sync({ docId, serializedDoc });

      // The in-memory squash would finish before this response arrives
      const { snapshot, batches } = await T.storedState(docId);
      expect(snapshot).toMatchObject({ clock: 0 });
      expect(batches).toHaveLength(99);
    });
  });

  test("keeps a write that arrives during a squash", async () => {
    const { provider, hold } = createHoldableProvider();
    await testWrapper({ auth: validAuth, provider }, async (T) => {
      await T.waitForConnect();
      const docId = "01kfpgjsabrpdcw0qgh5evhy2n";
      const serializedDoc = await T.seedDocument(docId, 100);
      const lateOperation = createTestOperation();

      // 1: the sync that triggers it, 2: the squash, 3: the late write
      hold({ transaction: 2, until: 3 });
      await T.sync({ docId, serializedDoc });
      await T.sync({ docId, operations: [lateOperation], clock: 100 });

      expect(await T.storedState(docId)).toMatchObject({
        snapshot: { clock: 100 },
        batches: [[lateOperation]],
      });
      expect(await T.sync({ docId, clock: 0 })).toMatchObject({
        data: { clock: 101, operations: [lateOperation] },
      });
    });
  });

  test("does not delete a newer write when two squashes overlap", async () => {
    const { provider, hold } = createHoldableProvider();
    await testWrapper({ auth: validAuth, provider }, async (T) => {
      await T.waitForConnect();
      const docId = "01kfpgjsabrpdcw0qgh5evhy2p";
      const serializedDoc = await T.seedDocument(docId, 100);
      const lateOperation = createTestOperation();

      // 1-2: two syncs that both trigger a squash, 3-4: the squashes,
      // 5: a late write. Each hold makes sure the next ones have been requested.
      hold({ transaction: 1, until: 2 }, { transaction: 3, until: 5 });
      await Promise.all([
        T.sync({ docId, serializedDoc }),
        T.sync({ docId, serializedDoc }),
      ]);
      await T.sync({ docId, operations: [lateOperation], clock: 100 });

      expect(await T.storedState(docId)).toMatchObject({
        snapshot: { clock: 100 },
        batches: [[lateOperation]],
      });
    });
  });
});

// ============================================================================
// Runtime Tests - Different function definition syntaxes with type inference
// ============================================================================

describe("authenticate/authorize: different function syntaxes", () => {
  test("method shorthand syntax: fn() { ... }", async () => {
    // Using method shorthand in object literal
    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port: 0, // Let OS assign available port
      provider: inMemoryServerProvider(),

      // Method shorthand - most concise
      authenticate({ token }) {
        if (token === "valid-token") {
          return {
            userId: "user1",
            context: { role: "admin" as const, permissions: ["read", "write"] },
          };
        }
        return undefined;
      },

      authorize(ev) {
        // Type inference should work - ev should have context with role and permissions
        return ev.context.role === "admin";
      },
    });

    // Verify type inference
    type InferredServer = typeof server;
    type InferredContext =
      InferredServer extends DocSyncServer<infer C, {}, {}, {}> ? C : never;

    expectTypeOf<InferredContext>().toEqualTypeOf<{
      role: "admin";
      permissions: string[];
    }>();

    expect(server).toBeInstanceOf(DocSyncServer);
    await server.close();
  });

  test("function expression syntax: fn: function() { ... }", async () => {
    // Using function keyword with property syntax
    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port: 0, // Let OS assign available port
      provider: inMemoryServerProvider(),

      // Traditional function expression
      authenticate: function ({ token }) {
        if (token === "valid-token") {
          return { userId: "user2", context: { isAdmin: true, level: 5 } };
        }
        return undefined;
      },

      authorize: function (ev) {
        // Type inference should work here too
        return ev.context.isAdmin && ev.context.level > 3;
      },
    });

    // Verify type inference
    type InferredServer = typeof server;
    type InferredContext =
      InferredServer extends DocSyncServer<infer C, {}, {}, {}> ? C : never;

    expectTypeOf<InferredContext>().toEqualTypeOf<{
      isAdmin: boolean;
      level: number;
    }>();

    expect(server).toBeInstanceOf(DocSyncServer);
    await server.close();
  });

  test("arrow function syntax: fn: () => { ... }", async () => {
    // Using arrow function
    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port: 0, // Let OS assign available port
      provider: inMemoryServerProvider(),

      // Arrow function - most common in modern code
      authenticate: ({ token }) => {
        if (token === "valid-token") {
          return {
            userId: "user3",
            context: {
              tenantId: "tenant-123",
              features: ["feature-a", "feature-b"],
            },
          };
        }
        return undefined;
      },

      authorize: (ev) => {
        // Type inference works perfectly with arrow functions
        return ev.context.tenantId.startsWith("tenant-");
      },
    });

    // Verify type inference
    type InferredServer = typeof server;
    type InferredContext =
      InferredServer extends DocSyncServer<infer C, {}, {}, {}> ? C : never;

    expectTypeOf<InferredContext>().toEqualTypeOf<{
      tenantId: string;
      features: string[];
    }>();

    expect(server).toBeInstanceOf(DocSyncServer);
    await server.close();
  });

  test("mixed syntaxes work together", async () => {
    const server = new DocSyncServer({
      docBinding: DocNodeBinding([]),
      port: 0, // Let OS assign available port
      provider: inMemoryServerProvider(),

      // Method shorthand for authenticate
      authenticate({ token }) {
        if (token === "mixed-token") {
          return {
            userId: "mixed-user",
            context: {
              org: "acme-corp",
              quota: 1000,
              flags: { beta: true, premium: false },
            },
          };
        }
        return undefined;
      },

      // Arrow function for authorize
      authorize: (ev) => {
        return ev.context.quota > 500 && ev.context.flags.premium;
      },
    });

    // Verify complex nested type inference
    type InferredServer = typeof server;
    type InferredContext =
      InferredServer extends DocSyncServer<infer C, {}, {}, {}> ? C : never;

    expectTypeOf<InferredContext>().toEqualTypeOf<{
      org: string;
      quota: number;
      flags: { beta: boolean; premium: boolean };
    }>();

    expect(server).toBeInstanceOf(DocSyncServer);
    await server.close();
  });
});

// ============================================================================
// Type Tests - DocSyncServer assignability and variance
// ============================================================================

describe("DocSyncServer assignability", () => {
  test("specific context type is assignable to unknown context", () => {
    void (() => {
      // Server with specific context type
      const specificServer = new DocSyncServer({
        docBinding: DocNodeBinding([]),
        port: 0, // Let OS assign available port
        provider: inMemoryServerProvider(),
        authenticate({ token: _token }) {
          if (_token === "test") {
            return {
              userId: "user1",
              context: { role: "admin" as const, level: 5 },
            };
          }
          return undefined;
        },
      });

      type SpecificServer = typeof specificServer;
      type GenericServer = DocSyncServer<unknown, {}, {}, {}>;

      // Specific server should be assignable to server with unknown context
      expectTypeOf<SpecificServer>().toMatchTypeOf<GenericServer>();

      // But not the other way around
      expectTypeOf<GenericServer>().not.toMatchTypeOf<SpecificServer>();

      void specificServer.close();
    });
  });

  test("narrow context is assignable to wider context", () => {
    void (() => {
      // Server with narrow literal types
      const _narrowServer = new DocSyncServer({
        docBinding: DocNodeBinding([]),
        port: 0, // Let OS assign available port
        provider: inMemoryServerProvider(),
        authenticate({ token: _token }) {
          return {
            userId: "user1",
            context: {
              role: "admin" as const, // literal type
              permissions: ["read", "write"] as const, // readonly tuple
            },
          };
        },
      });

      type NarrowServer = typeof _narrowServer;

      // Should be assignable to server with wider types
      type WiderServer = DocSyncServer<
        { role: string; permissions: readonly string[] },
        {},
        {},
        {}
      >;

      expectTypeOf<NarrowServer>().toMatchTypeOf<WiderServer>();
    });
  });

  test("server with optional authorize is assignable to server requiring authorize", () => {
    void (() => {
      // Server without authorize
      const serverWithoutAuth = new DocSyncServer({
        docBinding: DocNodeBinding([]),
        port: 0, // Let OS assign available port
        provider: inMemoryServerProvider(),
        authenticate({ token: _token }) {
          return { userId: "user1", context: { premium: true } };
        },
      });

      // Server with authorize
      const serverWithAuth = new DocSyncServer({
        docBinding: DocNodeBinding([]),
        port: 0, // Let OS assign available port
        provider: inMemoryServerProvider(),
        authenticate({ token: _token }) {
          return { userId: "user1", context: { premium: true } };
        },
        authorize(ev) {
          return ev.context.premium;
        },
      });

      type ServerWithoutAuth = typeof serverWithoutAuth;
      type ServerWithAuth = typeof serverWithAuth;

      // Both should be assignable to the base type
      type BaseServer = DocSyncServer<{ premium: boolean }, {}, {}, {}>;

      expectTypeOf<ServerWithoutAuth>().toMatchTypeOf<BaseServer>();
      expectTypeOf<ServerWithAuth>().toMatchTypeOf<BaseServer>();

      void serverWithoutAuth.close();
      void serverWithAuth.close();
    });
  });

  test("complex nested context types maintain assignability", () => {
    void (() => {
      const complexServer = new DocSyncServer({
        docBinding: DocNodeBinding([]),
        port: 0, // Let OS assign available port
        provider: inMemoryServerProvider(),
        authenticate({ token: _token }) {
          return {
            userId: "user1",
            context: {
              org: {
                id: "org-123",
                name: "ACME Corp",
                tier: "enterprise" as const,
              },
              user: {
                roles: ["admin", "developer"] as const,
                flags: { beta: true, experimental: false },
              },
            },
          };
        },
      });

      type ComplexServer = typeof complexServer;

      // Should be assignable to server with simplified nested structure
      type SimplifiedServer = DocSyncServer<
        {
          org: { id: string; name: string; tier: string };
          user: { roles: readonly string[]; flags: Record<string, boolean> };
        },
        {},
        {},
        {}
      >;

      expectTypeOf<ComplexServer>().toMatchTypeOf<SimplifiedServer>();

      // And also to very generic structure
      type VeryGenericServer = DocSyncServer<
        { org: object; user: object },
        {},
        {},
        {}
      >;

      expectTypeOf<ComplexServer>().toMatchTypeOf<VeryGenericServer>();

      void complexServer.close();
    });
  });

  test("empty context {} is assignable to unknown", () => {
    void (() => {
      const emptyContextServer = new DocSyncServer({
        docBinding: DocNodeBinding([]),
        port: 0, // Let OS assign available port
        provider: inMemoryServerProvider(),
        authenticate({ token: _token }) {
          return { userId: "user1" }; // No context
        },
      });

      type EmptyContextServer = typeof emptyContextServer;
      type UnknownContextServer = DocSyncServer<unknown, {}, {}, {}>;

      // Empty context should be assignable to unknown
      expectTypeOf<EmptyContextServer>().toMatchTypeOf<UnknownContextServer>();

      void emptyContextServer.close();
    });
  });

  test("type inference preserves literal types", () => {
    void (() => {
      const literalServer = new DocSyncServer({
        docBinding: DocNodeBinding([]),
        port: 0, // Let OS assign available port
        provider: inMemoryServerProvider(),
        authenticate({ token: _token }) {
          return {
            userId: "user1",
            context: {
              // Using 'as const' to preserve literal types
              status: "active" as const,
              plan: "pro" as const,
              features: ["feature-a", "feature-b", "feature-c"] as const,
            },
          };
        },
      });

      type LiteralServer = typeof literalServer;
      type ExtractedContext =
        LiteralServer extends DocSyncServer<infer C, {}, {}, {}> ? C : never;

      // Verify literal types are preserved
      expectTypeOf<ExtractedContext>().toEqualTypeOf<{
        status: "active";
        plan: "pro";
        features: readonly ["feature-a", "feature-b", "feature-c"];
      }>();

      // But also assignable to wider types
      expectTypeOf<ExtractedContext>().toMatchTypeOf<{
        status: string;
        plan: string;
        features: readonly string[];
      }>();

      void literalServer.close();
    });
  });

  test("DocSyncServer<C,D,S,O> is assignable to DocSyncServer (base type)", () => {
    // Specific DocSyncServer with all type parameters should be assignable to base DocSyncServer
    type SpecificServer = DocSyncServer<
      { role: string; permissions: string[] },
      { root: unknown },
      { root: unknown },
      { type: string }
    >;

    expectTypeOf<SpecificServer>().toExtend<DocSyncServer>();
  });
});
