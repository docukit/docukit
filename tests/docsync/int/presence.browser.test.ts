import { expect, test } from "vitest";
import { testWrapper } from "./utils.js";

test("a delayed remote update cannot restore a cleared selection in a local tab", async () => {
  await testWrapper(async ({ docId, reference, otherTab, addNewDevice }) => {
    const { userId } = (await reference.client["_localPromise"]).identity;
    const otherProfile = await addNewDevice({ userId });
    otherProfile.client["_bcHelper"]?.close();
    await reference.loadDoc();
    await otherTab.loadDoc();
    await otherProfile.loadDoc();
    await expect
      .poll(() => otherTab.client["_collabDocIds"].has(docId))
      .toBe(true);

    const senderId = reference.client["_clientId"];
    const localSelections: unknown[] = [];
    let remoteSelection: unknown;
    const stopLocal = otherTab.client.getPresence({ docId }, (presence) => {
      localSelections.push(presence[senderId]);
    });
    const stopRemote = otherProfile.client.getPresence(
      { docId },
      (presence) => {
        remoteSelection = presence[senderId];
      },
    );
    const delayed = reference.holdPresenceUpdates();
    try {
      const selection = { anchor: 3, focus: 7 };
      reference.client.setPresence({ docId, presence: selection });
      await expect.poll(delayed.pending).toBe(1);
      reference.client.setPresence({ docId, presence: null });
      await expect.poll(delayed.pending).toBe(2);
      await expect.poll(() => localSelections).toEqual([selection, undefined]);

      delayed.releaseNext();
      await expect.poll(() => remoteSelection).toEqual(selection);
      delayed.releaseNext();
      await expect.poll(() => remoteSelection).toBeUndefined();
      otherProfile.disconnect();
      // This event follows the delayed updates on the local tab's socket.
      await expect
        .poll(() => otherTab.client["_collabDocIds"].has(docId))
        .toBe(false);
      expect(localSelections).toStrictEqual([selection, undefined]);
    } finally {
      delayed.restore();
      stopLocal();
      stopRemote();
    }
  });
});

test("a new local tab reads the latest selection even while the server has an older one", async () => {
  await testWrapper(async ({ docId, reference, otherTab, addNewDevice }) => {
    const { userId } = (await reference.client["_localPromise"]).identity;
    const otherProfile = await addNewDevice({ userId });
    otherProfile.client["_bcHelper"]?.close();
    await reference.loadDoc();
    await otherProfile.loadDoc();

    const senderId = reference.client["_clientId"];
    const earlier = { anchor: 3, focus: 7 };
    const current = { anchor: 4, focus: 9 };
    let remoteSelection: unknown;
    let localSelection: unknown;
    const stopRemote = otherProfile.client.getPresence(
      { docId },
      (presence) => {
        remoteSelection = presence[senderId];
      },
    );
    try {
      reference.client.setPresence({ docId, presence: earlier });
      await expect.poll(() => remoteSelection).toEqual(earlier);
      const delayed = reference.holdPresenceUpdates();
      reference.client.setPresence({ docId, presence: current });
      await expect.poll(delayed.pending).toBe(1);
      await otherTab.loadDoc({ createIfMissing: false });
      const stopLocal = otherTab.client.getPresence({ docId }, (presence) => {
        localSelection = presence[senderId];
      });
      try {
        await expect
          .poll(() => otherTab.client["_collabDocIds"].has(docId))
          .toBe(true);
        await expect.poll(() => localSelection).toEqual(current);
        expect(remoteSelection).toStrictEqual(earlier);
        delayed.restore();
        await expect.poll(() => remoteSelection).toEqual(current);

        // Simulate a tab that disappears before it can notify its local peers.
        reference.client["_bcHelper"]?.close();
        reference.disconnect();
        await expect.poll(() => localSelection).toBeUndefined();
        await expect.poll(() => remoteSelection).toBeUndefined();
      } finally {
        delayed.restore();
        stopLocal();
      }
    } finally {
      stopRemote();
    }
  });
});

test("a local tab opens a stored document offline and stops showing a selection when the other tab closes it", async () => {
  await testWrapper(async ({ docId, reference, otherTab }) => {
    reference.disconnect();
    otherTab.disconnect();
    await reference.loadDoc();
    const selection = { anchor: 3, focus: 7 };
    reference.client.setPresence({ docId, presence: selection });
    await otherTab.loadDoc({ createIfMissing: false });

    const senderId = reference.client["_clientId"];
    let localSelection: unknown;
    const stopLocal = otherTab.client.getPresence({ docId }, (presence) => {
      localSelection = presence[senderId];
    });
    try {
      await expect.poll(() => localSelection).toEqual(selection);
      reference.unLoadDoc();
      await expect.poll(() => localSelection).toBeUndefined();
    } finally {
      stopLocal();
    }
  });
});
