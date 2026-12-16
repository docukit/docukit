"use client";

import { DocNodeBinding } from "@docukit/docsync-react/docnode";
import {
  indexedDBProvider,
  createDocSyncClient,
} from "@docukit/docsync-react/client";
import { useEffect, useState } from "react";
import type { DocConfig } from "@docukit/docnode";
import { env } from "@/env";

// Each browser profile has its own pair of simulated devices. Keep both IDs
// stable across reloads without changing the users' existing document storage.
const seedDemoIdentity = (userId: string, device: "a" | "b") =>
  new Promise<void>((resolve, reject) => {
    const opening = indexedDB.open("docsync:metadata", 1);
    opening.onupgradeneeded = () =>
      opening.result.createObjectStore("metadata");
    opening.onerror = () =>
      reject(opening.error ?? new Error("Metadata database failed to open"));
    opening.onsuccess = () => {
      const db = opening.result;
      const tx = db.transaction("metadata", "readwrite");
      const store = tx.objectStore("metadata");
      const installation = store.get("demoInstallationId");
      installation.onsuccess = () => {
        const stored: unknown = installation.result;
        const id = typeof stored === "string" ? stored : crypto.randomUUID();
        if (stored !== id) store.put(id, "demoInstallationId");
        store.put(userId, "userId");
        store.put(`${id}:${device}`, "deviceId");
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error ?? new Error("Metadata transaction aborted"));
      };
    };
  });

const createClientForUser = async (
  userId: string,
  device: "a" | "b",
  docConfigs: DocConfig[],
) => {
  await seedDemoIdentity(userId, device);
  const result = createDocSyncClient({
    server: {
      url: env.NEXT_PUBLIC_DOCSYNC_SERVER_URL,
      auth: {
        mode: "token",
        getToken: () => userId, // Use userId as token
      },
    },
    local: { provider: indexedDBProvider },
    docBinding: DocNodeBinding(docConfigs),
  });
  await result.client?.["_localPromise"];
  return result;
};

async function initializeMultiClients(docConfigs: DocConfig[]) {
  // Reference client (user1, device A)
  const {
    useDoc: useReferenceDoc,
    usePresence: useReferencePresence,
    client: referenceClient,
  } = await createClientForUser("user1", "a", docConfigs);

  // Other tab client (user1, device A - same device as reference)
  const {
    useDoc: useOtherTabDoc,
    usePresence: useOtherTabPresence,
    client: otherTabClient,
  } = await createClientForUser("user1", "a", docConfigs);

  // Other device client (user2, device B - different device)
  const {
    useDoc: useOtherDeviceDoc,
    usePresence: useOtherDevicePresence,
    client: otherDeviceClient,
  } = await createClientForUser("user2", "b", docConfigs);

  return {
    useReferenceDoc,
    useReferencePresence,
    referenceClient,
    useOtherTabDoc,
    useOtherTabPresence,
    otherTabClient,
    useOtherDeviceDoc,
    useOtherDevicePresence,
    otherDeviceClient,
  };
}

let initialization = Promise.resolve();

export function createMultiClients(docConfigs: DocConfig[]) {
  let pending: ReturnType<typeof initializeMultiClients> | undefined;
  return function useClients() {
    const [state, setState] = useState(
      (): {
        clients?: Awaited<ReturnType<typeof initializeMultiClients>>;
        error?: Error;
      } => ({}),
    );
    useEffect(() => {
      // Capture each synthetic identity before another example or tab can
      // replace the shared metadata that the DocSync clients read at startup.
      if (!pending) {
        const initialize = () => initializeMultiClients(docConfigs);
        pending = navigator.locks
          ? Promise.resolve(
              navigator.locks.request("docukit:demo-identities", initialize),
            )
          : initialization.then(initialize);
        initialization = pending.then(
          () => undefined,
          () => undefined,
        );
      }
      void pending.then(
        (clients) => setState({ clients }),
        (error: unknown) =>
          setState({
            error: error instanceof Error ? error : new Error(String(error)),
          }),
      );
    }, []);
    if (state.error) throw state.error;
    return state.clients;
  };
}
