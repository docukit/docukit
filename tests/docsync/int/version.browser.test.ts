import { describe, expect, test } from "vitest";
import { io } from "socket.io-client";
import { Doc, type Operations } from "@docukit/docnode";
import {
  commitEdits,
  getTestServerUrl,
  openTestChannel,
  testDocConfig,
  testWrapper,
  waitForLocalBroadcast,
} from "./utils.js";
import { ChildNode } from "./docConfig.js";

/** The operations of one edit, made outside any DocSync client. */
const editOperations = (docId: string, text: string) => {
  const doc = new Doc({ ...testDocConfig, id: docId });
  const operations: Operations[] = [];
  doc.onChange((event) => operations.push(event.operations));
  const child = doc.createNode(ChildNode);
  child.state.value.set(text);
  doc.root.append(child);
  doc.forceCommit();
  return operations;
};

describe("version check", () => {
  test("the server rejects a 0.4.x client, which sends no version, and stores nothing it sent", async () => {
    await testWrapper(async ({ docId, reference, otherDevice }) => {
      const { userId } = (await reference.client["_localPromise"]).identity;
      // A 0.4.x client logs in like this one, only without `version`.
      const oldClient = io(getTestServerUrl(), {
        auth: {
          token: `test-token-${userId}`,
          deviceId: crypto.randomUUID(),
          clientId: crypto.randomUUID(),
          claimedUserId: userId,
        },
        transports: ["websocket"],
      });
      oldClient.emit("sync", {
        type: "test",
        docId,
        operations: editOperations(docId, "from 0.4.x"),
        serializedDoc: null,
        clock: 0,
      });

      const error = await new Promise<Error>((resolve) =>
        oldClient.once("connect_error", resolve),
      );
      expect(error.message).toBe("Version mismatch");
      // Socket.IO does not retry a rejection from the server's middleware.
      expect(oldClient.active).toBe(false);

      await reference.loadDoc();
      commitEdits(reference, ["from 0.5.0"]);
      await otherDevice.loadDoc();
      await otherDevice.assertMemoryDoc(["from 0.5.0"]);
    });
  });

  test("a client of another version gets versionMismatch, stops connecting and does not sync", async () => {
    await testWrapper(
      async ({ docId, reference, otherDevice, addTabOfVersion }) => {
        const { tab, versionMismatches } = await addTabOfVersion(2);
        await expect.poll(versionMismatches).toBe(1);
        // `active` is false only when Socket.IO plans no reconnection.
        expect(tab.client["_socket"].active).toBe(false);

        // It keeps working locally, as when offline, and its queries show
        // the rejection.
        await tab.loadDoc();
        commitEdits(tab, ["from version 2"]);
        await tab.assertIDBDoc({ doc: [], ops: ["from version 2"] });
        const query = tab.client
          .getDocObserver({ type: "test", id: docId })
          .getSnapshot();
        expect(query).toMatchObject({
          status: "error",
          fetchStatus: "paused",
          error: { type: "ConnectionError", message: "Version mismatch" },
        });

        await reference.loadDoc();
        commitEdits(reference, ["from this version"]);
        await otherDevice.loadDoc();
        await otherDevice.assertMemoryDoc(["from this version"]);
        await tab.assertMemoryDoc(["from version 2"]);
        expect(versionMismatches()).toBe(1);
      },
    );
  });

  test("tabs of two versions do not exchange operations over the BroadcastChannel", async () => {
    await testWrapper(async ({ reference, otherTab, addTabOfVersion }) => {
      const { tab } = await addTabOfVersion(2);
      await tab.loadDoc();
      await reference.loadDoc();
      await otherTab.loadDoc();

      // The old tab's broadcast goes out first: if the channel were shared,
      // it would reach the other tabs before the new tab's one.
      commitEdits(tab, ["from version 2"]);
      commitEdits(reference, ["from this version"]);
      await otherTab.assertMemoryDoc(["from this version"]);
      await tab.assertMemoryDoc(["from version 2"]);
    });
  });

  test("a 0.4.x tab never shares the channel, whatever its user id", async () => {
    await testWrapper(async ({ reference, otherTab, addTabOfVersion }) => {
      const { userId } = (await reference.client["_localPromise"]).identity;
      const { tab } = await addTabOfVersion(2);
      await tab.loadDoc();
      await reference.loadDoc();
      await otherTab.loadDoc();

      // What a tab of another version sends...
      const sent: unknown[] = [];
      const tabChannel = openTestChannel(`docsync/v2:${userId}`);
      tabChannel.onmessage = (event) => sent.push(event.data);
      commitEdits(tab, ["from version 2"]);
      await waitForLocalBroadcast();
      expect(sent).toHaveLength(1);
      // ...on the channel of a 0.4.x tab whose user id is `v{VERSION}:` and
      // this user's id: 0.4.x named it `docsync:${userId}`.
      const version = reference.client["_version"];
      const oldTab = openTestChannel(`docsync:v${version}:${userId}`);
      oldTab.postMessage(sent[0]);

      commitEdits(reference, ["from this version"]);
      await otherTab.assertMemoryDoc(["from this version"]);
      tabChannel.close();
      oldTab.close();
    });
  });
});
