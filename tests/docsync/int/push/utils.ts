import type { DocSyncClient } from "@docukit/docsync/client";
import { expect, vi } from "vitest";
import { waitForOwnSubscription } from "../convergenceUtils.js";
import { ChildNode } from "../docConfig.js";
import type { testWrapper } from "../utils.js";

export type Clients = Parameters<Parameters<typeof testWrapper>[0]>[0];
export type Device = Clients["reference"];

export const tick = (ms = 3) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Every event the server sends to this device, with its arguments. */
export const recordPushes = (device: Device) => {
  const received: unknown[][] = [];
  device.client["_socket"].onAny((event: string, ...args: unknown[]) => {
    if (event === "operations") received.push(args);
  });
  return received;
};

export const sentSyncs = (device: Device) =>
  device.reqSpy.mock.calls
    .filter(([event]) => event === "sync")
    .map(([, payload]) => payload);

export const texts = (device: Device) => {
  const values: string[] = [];
  device.doc?.root.children().forEach((node) => {
    if (node.is(ChildNode)) values.push(node.state.value.get());
  });
  return values;
};

/**
 * Waits until each connected device subscribed and reconciled the response.
 * An edit made while its own subscription is on the wire can end up in a
 * different order than the server's (issue #97), which these tests are not
 * about.
 */
export const waitForSubscriptions = async (
  clients: Clients,
  devices: Device[],
) => {
  for (const device of devices) {
    await expect.poll(() => device.client["_socket"].connected).toBe(true);
    await waitForOwnSubscription(device, clients.docId);
  }
};

/**
 * Holds the tab's storage writes from now on, as a tab that is slow, or dead,
 * would. `release` runs them, in order; `abandon` never does, as for a tab
 * that died.
 */
export const holdStorageWrites = async <
  D extends object,
  S extends object,
  O extends object,
>(device: {
  client: DocSyncClient<D, S, O>;
}) => {
  const { provider } = await device.client["_localPromise"];
  const transaction = provider.transaction.bind(provider);
  const held: (() => void)[] = [];
  const spy = vi
    .spyOn(provider, "transaction")
    .mockImplementation((mode, callback) => {
      if (mode !== "readwrite") return transaction(mode, callback);
      return new Promise((resolve, reject) => {
        held.push(() => {
          transaction(mode, callback).then(resolve, reject);
        });
      });
    });
  return {
    release: () => {
      spy.mockRestore();
      for (const write of held.splice(0)) write();
    },
    abandon: () => spy.mockRestore(),
    held: () => held.length,
  };
};

/**
 * The next read of the tab's storage returns what it had when it ran, but only
 * once released: a request built from it goes out late.
 */
export const holdNextStorageRead = async <
  D extends object,
  S extends object,
  O extends object,
>(device: {
  client: DocSyncClient<D, S, O>;
}) => {
  const { provider } = await device.client["_localPromise"];
  const transaction = provider.transaction.bind(provider);
  let capture!: () => void;
  let release!: () => void;
  const captured = new Promise<void>((resolve) => (capture = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const spy = vi
    .spyOn(provider, "transaction")
    .mockImplementation(async (mode, callback) => {
      if (mode !== "readonly") return transaction(mode, callback);
      spy.mockRestore();
      const result = await transaction(mode, callback);
      capture();
      await released;
      return result;
    });
  return { captured, release };
};

/** The tab keeps its edits in storage instead of sending them. */
export const holdEdits = (device: Device) => {
  device.client["_collabMaxDebounce"] = 60_000;
  device.client["_singleClientMaxDebounce"] = 60_000;
};

export const syncFast = (devices: Device[]) => {
  for (const device of devices) {
    device.client["_collabMaxDebounce"] = 0;
    device.client["_singleClientMaxDebounce"] = 0;
  }
};

/**
 * Observes a document that does not exist, without creating it, until the
 * server answers that it has none. Returns how to stop.
 */
export const observeWithoutCreating = async (device: Device, docId: string) => {
  const observer = device.client.getDocObserver({ type: "test", id: docId });
  const stop = observer.subscribe(() => undefined);
  await waitForOwnSubscription(device, docId);
  await expect.poll(() => device.client["_syncQueue"].size).toBe(0);
  return stop;
};
