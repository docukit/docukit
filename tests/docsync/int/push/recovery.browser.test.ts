import { describe, expect, test } from "vitest";
import {
  expectLiveDocsToMatchServer,
  prependChild,
  prependOperations,
  waitForSettled,
} from "../convergenceUtils.js";
import {
  editServerDocDuringDeletion,
  startOwnServer,
} from "../serverCommands.js";
import { testWrapper } from "../utils.js";
import {
  holdStorageWrites,
  observeWithoutCreating,
  recordPushes,
  syncFast,
  texts,
  tick,
  waitForSubscriptions,
} from "./utils.js";

describe("A device recovers its place in the order", () => {
  test("after a request that the server saved times out", async () => {
    await testWrapper(async (clients) => {
      const { reference, otherDevice } = clients;
      const devices = [reference, otherDevice];
      for (const device of devices) await device.loadDoc();
      syncFast(devices);
      await waitForSubscriptions(clients, devices);

      const slowResponse = reference.holdNextSyncRequest("response");
      reference.client["_requestTimeout"] = 30;
      prependChild(reference, "Own");
      await slowResponse.captured;
      await expect.poll(() => reference.client["_syncRetryState"].size).toBe(1);
      reference.client["_requestTimeout"] = 5000;
      // Pushed before the retry: this device does not know the clock of its
      // own batch, so it cannot number this one.
      prependChild(otherDevice, "Remote");

      await expectLiveDocsToMatchServer(clients, devices);
      await reference.assertIDBDoc({ doc: ["Remote", "Own"], ops: [] });
      expect(await reference.storedClock()).toBe(
        await otherDevice.storedClock(),
      );
      slowResponse.restore();
    });
  });

  test("when a batch is saved outside a sync before its subscription is answered", async () => {
    await testWrapper(async (clients) => {
      const { docId, reference, otherDevice } = clients;
      await otherDevice.loadDoc();
      await waitForSubscriptions(clients, [otherDevice]);
      const operations = prependOperations(otherDevice, "Server");

      const subscription = reference.holdNextSyncRequest("response");
      await reference.loadDoc();
      await subscription.captured;
      const dirty = new Promise<void>((resolve) => {
        reference.client["_socket"].on("dirty", () => resolve());
      });
      await editServerDocDuringDeletion(docId, operations);
      await dirty;
      subscription.release();

      await reference.assertMemoryDoc(["Server"]);
      await reference.assertIDBDoc({ doc: ["Server"], ops: [] });
      subscription.restore();
    });
  });

  test("when another tab stores a batch that its own server never pushed", async () => {
    const server = await startOwnServer();
    const otherProcess = await startOwnServer(server);
    try {
      await testWrapper(
        async (clients) => {
          const { docId, reference, otherDevice } = clients;
          const { identity } = await reference.client["_localPromise"];
          const sibling = await clients.addNewDevice({
            userId: identity.userId,
            port: otherProcess.port,
          });
          const devices = [reference, sibling, otherDevice];
          for (const device of devices) await device.loadDoc();
          syncFast(devices);
          sibling.client["_storageGapTimeout"] = 20;
          await waitForSubscriptions(clients, devices);

          prependChild(otherDevice, "Remote");
          await reference.assertMemoryDoc(["Remote"]);
          await sibling.assertMemoryDoc(["Remote"]);
          // It subscribed again, so it can number what its server pushes.
          await expect
            .poll(() => sibling.client["_docsCache"].get(docId)?.stream?.clock)
            .toBe(await reference.storedClock());
        },
        { port: server.port },
      );
    } finally {
      await otherProcess.stop();
      await server.stop();
    }
  });

  test("when that happens again and again, without waiting for a pause", async () => {
    const server = await startOwnServer();
    const otherProcess = await startOwnServer(server);
    try {
      await testWrapper(
        async (clients) => {
          const { reference, otherDevice } = clients;
          const { identity } = await reference.client["_localPromise"];
          const sibling = await clients.addNewDevice({
            userId: identity.userId,
            port: otherProcess.port,
          });
          const devices = [reference, sibling, otherDevice];
          for (const device of devices) await device.loadDoc();
          syncFast(devices);
          sibling.client["_storageGapTimeout"] = 100;
          await waitForSubscriptions(clients, devices);

          let isTyping = true;
          const typing = (async () => {
            while (isTyping) {
              prependChild(otherDevice, "Remote");
              await tick(10);
            }
          })();
          try {
            await expect.poll(() => texts(sibling)).toContain("Remote");
          } finally {
            isTyping = false;
            await typing;
          }
          await expect
            .poll(() => texts(sibling))
            .toStrictEqual(texts(otherDevice));
        },
        { port: server.port },
      );
    } finally {
      await otherProcess.stop();
      await server.stop();
    }
  });

  test("when a second gap in storage follows the first one", async () => {
    await testWrapper(async (clients) => {
      const { reference, otherTab, otherDevice } = clients;
      const devices = [reference, otherTab, otherDevice];
      for (const device of devices) await device.loadDoc();
      syncFast(devices);
      otherTab.client["_storageGapTimeout"] = 150;
      await waitForSubscriptions(clients, devices);

      // The reference tab sends a batch and does not store it.
      const sendWithoutStoring = async (text: string) => {
        const request = reference.holdNextSyncRequest();
        prependChild(reference, text);
        await request.captured;
        const storage = await holdStorageWrites(reference);
        request.restore();
        return storage;
      };
      const slowStorage = await sendWithoutStoring("Sibling 1");
      await otherDevice.assertMemoryDoc(["Sibling 1"]);
      prependChild(otherDevice, "Remote 1");
      const first = ["Remote 1", "Sibling 1"];
      await expect
        .poll(
          () =>
            otherTab.client["_docsCache"].get(clients.docId)?.stream?.folds
              .length,
        )
        .toBe(1);
      slowStorage.release();
      await otherTab.assertIDBDoc({ doc: first, ops: [] });
      await otherTab.assertMemoryDoc(first);

      // It dies before it stores the next one.
      const deadStorage = await sendWithoutStoring("Sibling 2");
      await otherDevice.assertMemoryDoc(["Sibling 2", ...first]);
      prependChild(otherDevice, "Remote 2");
      const second = ["Remote 2", "Sibling 2", ...first];
      await otherTab.assertIDBDoc({ doc: second, ops: [] });
      await otherTab.assertMemoryDoc(second);
      deadStorage.abandon();
    });
  });
});

describe("A document that did not exist", () => {
  test("reaches the server when a second observer creates it", async () => {
    await testWrapper(async (clients) => {
      const { reference, otherDevice } = clients;
      const stop = await observeWithoutCreating(reference, clients.docId);

      await reference.loadDoc();
      // Without an edit: only the document itself has to be uploaded.
      await waitForSettled(clients, [reference]);
      await otherDevice.loadDoc({ createIfMissing: false });
      await otherDevice.assertMemoryDoc([]);
      stop();
    });
  });

  test("is no longer followed once its last observer leaves", async () => {
    await testWrapper(async (clients) => {
      const { reference, otherDevice } = clients;
      const stop = await observeWithoutCreating(reference, clients.docId);
      const toReference = recordPushes(reference);
      stop();
      await expect.poll(() => reference.client["_docsCache"].size).toBe(0);

      await otherDevice.loadDoc();
      prependChild(otherDevice, "Hello");
      await otherDevice.assertIDBDoc({ doc: ["Hello"], ops: [] });
      await tick(10);
      expect(toReference).toStrictEqual([]);
    });
  });
});
