import { describe, expect, test } from "vitest";
import { generateDocId, generateUserId } from "../utils.js";
import { type LettersDevice, openLettersDevice } from "./lettersDevice.js";
import { holdNextStorageRead, holdStorageWrites, tick } from "./utils.js";

const withDevices = async (
  run: (devices: {
    tab: LettersDevice;
    siblingTab: LettersDevice;
    otherDevice: LettersDevice;
    openNew: () => Promise<LettersDevice>;
  }) => Promise<void>,
) => {
  const docId = generateDocId();
  const userId = generateUserId();
  const opened: LettersDevice[] = [];
  const open = async (user: string) => {
    const device = await openLettersDevice(docId, user);
    opened.push(device);
    return device;
  };
  try {
    await run({
      tab: await open(userId),
      siblingTab: await open(userId),
      otherDevice: await open(generateUserId()),
      openNew: () => open(generateUserId()),
    });
  } finally {
    for (const device of opened) device.leave();
  }
};

describe("A subscription brings batches the device may have already", () => {
  test("one that was waiting for storage when the connection dropped", async () => {
    await withDevices(async ({ tab, siblingTab, otherDevice }) => {
      siblingTab.leave();
      const slowStorage = await holdStorageWrites(tab);
      otherDevice.type("A");
      await expect.poll(slowStorage.held).toBe(1);
      tab.disconnect();
      otherDevice.type("B");
      await otherDevice.settled();

      tab.connect();
      await expect.poll(() => tab.client["_socket"].connected).toBe(true);
      await tick(10);
      slowStorage.release();
      await tab.shows("AB");
    });
  });

  test.each([
    { own: "", expected: "AB" },
    { own: "x", expected: "ABx" },
  ])(
    "one that another tab stored first, with '$own' to send",
    async ({ own, expected }) => {
      await withDevices(async ({ tab, siblingTab, otherDevice, openNew }) => {
        tab.disconnect();
        if (own) {
          tab.type(own);
          await expect
            .poll(async () => (await tab.stored()).pending)
            .toEqual([own]);
        }
        const subscription = await holdNextStorageRead(tab);
        tab.connect();
        await subscription.captured;
        // The sibling stores the first batch, and never sees the second.
        otherDevice.type("A");
        await expect
          .poll(async () => (await siblingTab.stored()).letters)
          .toBe("A");
        siblingTab.disconnect();
        otherDevice.type("B");
        await otherDevice.settled();
        subscription.release();

        await tab.shows(expected);
        // Sent once: a new device gets the same.
        await (await openNew()).shows(expected);
      });
    },
  );

  test("its own, when another tab stored the whole response first", async () => {
    await withDevices(async ({ tab, siblingTab, otherDevice, openNew }) => {
      tab.disconnect();
      siblingTab.disconnect();
      tab.type("x");
      await expect
        .poll(async () => (await tab.stored()).pending)
        .toEqual(["x"]);
      // The tab sends its edit and is slow to store the answer.
      const slowStorage = await holdStorageWrites(tab);
      tab.connect();
      await otherDevice.shows("x");
      await expect.poll(slowStorage.held).toBe(1);
      otherDevice.type("A");
      await otherDevice.settled();
      // What the server has reaches the storage they share some other way.
      await siblingTab.storeCopy({ letters: "xA", clock: 2 });
      slowStorage.release();

      await tab.shows("xA");
      await (await openNew()).shows("xA");
    });
  });
});
