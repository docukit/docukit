import { expect, test } from "vitest";
import { prependChild } from "../convergenceUtils.js";
import { startOwnServer } from "../serverCommands.js";
import { testWrapper } from "../utils.js";
import { recordPushes, syncFast, waitForSubscriptions } from "./utils.js";

test("a user who loses access gets no more of the document", async () => {
  const server = await startOwnServer();
  try {
    await testWrapper(
      async (clients) => {
        const { docId, reference, otherDevice } = clients;
        const reader = await clients.addNewDevice();
        const devices = [reference, otherDevice, reader];
        for (const device of devices) await device.loadDoc();
        syncFast(devices);
        await waitForSubscriptions(clients, devices);
        prependChild(otherDevice, "Shared");
        for (const device of devices) await device.assertMemoryDoc(["Shared"]);

        const toReference = recordPushes(reference);
        const { identity } = await reference.client["_localPromise"];
        await server.revoke(identity.userId);
        prependChild(otherDevice, "Secret 1");
        prependChild(otherDevice, "Secret 2");
        const all = ["Secret 2", "Secret 1", "Shared"];
        await reader.assertMemoryDoc(all);
        await otherDevice.assertIDBDoc({ doc: all, ops: [] });

        // It is told why instead of going quiet.
        await expect
          .poll(
            () =>
              reference.client["_docsCache"].get(docId)?.queryResult.error
                ?.message,
          )
          .toBe("Access denied");
        expect(toReference).toStrictEqual([]);
        await reference.assertMemoryDoc(["Shared"]);
        await reference.assertIDBDoc({ doc: ["Shared"], ops: [] });
      },
      { port: server.port },
    );
  } finally {
    await server.stop();
  }
});
