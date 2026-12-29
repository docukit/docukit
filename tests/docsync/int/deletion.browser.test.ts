import { expect, test, vi } from "vitest";
import { commands } from "vitest/browser";
import { seedMetadata } from "../metadataUtils.js";
import {
  commitEdits,
  hasStoredDeletion,
  runWorkerClient,
  testWrapper,
} from "./utils.js";
import "./serverCommands.js";

const deleted = (docId: string) => ({
  status: "success",
  fetchStatus: "idle",
  data: { docId, deleted: true },
});

test("a committed deletion reaches a subscribed device and its disconnected tab", async () => {
  await testWrapper(async ({ docId, reference, otherTab, otherDevice }) => {
    await reference.loadDoc();
    commitEdits(reference, ["saved"]);
    await reference.assertIDBDoc({ doc: ["saved"], ops: [] });
    await otherTab.loadDoc();
    await otherDevice.loadDoc({ createIfMissing: false });
    otherTab.disconnect();
    await commands.deleteServerDoc(docId);
    for (const device of [reference, otherTab, otherDevice]) {
      const { client, assertIDBDoc } = device;
      const query = client.getDocObserver({
        id: docId,
        type: "test",
        createIfMissing: true,
      });
      await expect.poll(query.getSnapshot).toStrictEqual(deleted(docId));

      await assertIDBDoc();
      expect(await hasStoredDeletion(device, docId)).toBe(true);
    }
    otherTab.connect();
    await expect.poll(() => otherTab.client["_socket"].connected).toBe(true);
    expect(
      otherTab.client.getDocObserver({ id: docId, type: "test" }).getSnapshot(),
    ).toStrictEqual(deleted(docId));
  });
});

test.each([false, true])(
  "a new device learns about deletion on sync (createIfMissing: %s)",
  async (createIfMissing) => {
    await testWrapper(async ({ docId, otherDevice }) => {
      await commands.deleteServerDoc(docId);
      const held = otherDevice.holdNextSyncRequest("response");
      const query = otherDevice.client.getDocObserver({
        id: docId,
        type: "test",
        createIfMissing,
      });
      const unsubscribe = query.subscribe(() => undefined);
      try {
        await held.captured;
        const local = query.getSnapshot();
        expect(local.status).toBe(createIfMissing ? "success" : "pending");
        expect(!!local.data?.doc).toBe(createIfMissing);
        expect(local.data?.deleted).toBeUndefined();
        held.release();
        await expect.poll(query.getSnapshot).toStrictEqual(deleted(docId));
        await otherDevice.assertIDBDoc();
      } finally {
        held.restore();
        unsubscribe();
      }
    });
  },
);

test("a deleted ID discards a late first upload and stays deleted offline after restart", async () => {
  await testWrapper(async ({ docId, reference, addNewDevice, otherDevice }) => {
    reference.disconnect();
    await reference.loadDoc();
    commitEdits(reference, ["unsent"]);
    await reference.assertIDBDoc({ doc: [], ops: ["unsent"] });
    await commands.deleteServerDoc(docId);
    reference.connect();
    const args = { id: docId, type: "test", createIfMissing: true };
    await expect
      .poll(reference.client.getDocObserver(args).getSnapshot)
      .toStrictEqual(deleted(docId));
    const { identity } = await reference.client["_localPromise"];
    const reload = await addNewDevice({ userId: identity.userId });
    reload.disconnect();
    await reload.loadDoc();
    expect(reload.client.getDocObserver(args).getSnapshot()).toStrictEqual(
      deleted(docId),
    );
    await reload.assertIDBDoc();
    expect(await hasStoredDeletion(otherDevice, docId)).toBe(false);
  });
});

test.each(["reconnect", "reopen"])(
  "a failed local purge closes the document immediately and retries on %s",
  async (retry) => {
    await testWrapper(async ({ reference, docId }) => {
      const { client } = reference;
      await reference.loadDoc();
      await expect.poll(() => client["_syncQueue"].size).toBe(0);
      const { provider } = await client["_localPromise"];
      const events: string[] = [];
      client.on("deletion", (event) => events.push(event.status));
      const original = reference.doc;
      const dispose = vi.spyOn(client["_docBinding"], "dispose");
      const write = vi
        .spyOn(provider, "transaction")
        .mockRejectedValueOnce(new Error("disk full"));
      try {
        await commands.deleteServerDoc(docId);
        await expect.poll(() => events).toStrictEqual(["error"]);
        const query = client.getDocObserver({
          id: docId,
          type: "test",
          createIfMissing: true,
        });
        expect(query.getSnapshot()).toStrictEqual(deleted(docId));

        expect(dispose).toHaveBeenCalledWith(original);
        await reference.assertIDBDoc({ doc: [], ops: [] });
        reference.disconnect();
        if (retry === "reconnect") reference.connect();
        else {
          reference.unLoadDoc();
          await expect.poll(() => client["_docsCache"].has(docId)).toBe(false);
          await reference.loadDoc();
        }
        await expect.poll(() => events).toStrictEqual(["error", "deleted"]);
        await reference.assertIDBDoc();
        expect(query.getSnapshot()).toStrictEqual(deleted(docId));
      } finally {
        dispose.mockRestore();
        write.mockRestore();
      }
    });
  },
);

test("a throwing sync listener cannot keep a deleted document or its unsent edits", async () => {
  await testWrapper(async ({ reference, docId }) => {
    const { client } = reference;
    await reference.loadDoc();
    await reference.assertIDBDoc({ doc: [], ops: [] });
    reference.disconnect();
    commitEdits(reference, ["offline"]);
    await reference.assertIDBDoc({ doc: [], ops: ["offline"] });
    await commands.deleteServerDoc(docId);

    const failure = new Error("sync observer failed");
    const report = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    client.on("sync", ({ data }) => {
      if (data?.deleted) throw failure;
    });
    const query = client.getDocObserver({ id: docId, type: "test" });
    const observed: unknown[] = [];
    client.on("sync", ({ data, error }) => {
      observed.push({ data, error, query: query.getSnapshot() });
    });
    try {
      reference.connect();
      await expect
        .poll(() => observed)
        .toStrictEqual([
          {
            data: { docId, deleted: true },
            error: undefined,
            query: deleted(docId),
          },
        ]);
      expect(await hasStoredDeletion(reference, docId)).toBe(true);
      await reference.assertIDBDoc();
      expect(report).toHaveBeenCalledWith("DocSync observer failed", failure);
    } finally {
      report.mockRestore();
    }
  });
});

test("a socket notification during a tab's deletion check emits only once", async () => {
  await testWrapper(async ({ reference, otherTab, docId }) => {
    const { client } = reference;
    await reference.loadDoc();
    await expect.poll(() => client["_syncQueue"].size).toBe(0);
    const events: string[] = [];
    client.on("deletion", ({ status }) => events.push(status));
    const { provider } = await client["_localPromise"];
    const transaction = provider.transaction.bind(provider);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi
      .spyOn(provider, "transaction")
      .mockImplementationOnce(async (mode, callback) => {
        await held;
        return transaction(mode, callback);
      });
    try {
      otherTab.client["_bcHelper"]!.broadcast({
        type: "DELETION_CHANGED",
        docId,
      });
      await expect.poll(() => read.mock.calls.length).toBe(1);
      await commands.deleteServerDoc(docId);
      await expect.poll(() => events).toStrictEqual(["deleted"]);
      release();
      await reference.assertIDBDoc();
      expect(events).toStrictEqual(["deleted"]);
    } finally {
      release();
      read.mockRestore();
    }
  });
});

test("a disconnected tab that missed the broadcast learns about deletion on reconnect", async () => {
  await testWrapper(async ({ reference, otherTab, docId }) => {
    await reference.loadDoc();
    await otherTab.loadDoc();
    otherTab.disconnect();
    otherTab.client["_bcHelper"]?.close();
    await commands.deleteServerDoc(docId);
    await expect.poll(() => hasStoredDeletion(reference, docId)).toBe(true);
    const { client } = otherTab;
    const query = client.getDocObserver({ id: docId, type: "test" });
    expect(query.getSnapshot().data?.doc).toBe(otherTab.doc);
    client.connect();
    await expect.poll(query.getSnapshot).toStrictEqual(deleted(docId));
  });
});

test("a tab that missed the deletion cannot persist a late edit", async () => {
  await testWrapper(async ({ reference, otherTab, docId }) => {
    await reference.loadDoc();
    await otherTab.loadDoc();
    otherTab.disconnect();
    otherTab.client["_bcHelper"]?.close();
    reference.disconnect();
    commitEdits(reference, ["first"]);
    await reference.assertIDBDoc({ doc: [], ops: ["first"] });
    await commands.deleteServerDoc(docId);
    reference.connect();
    await expect.poll(() => hasStoredDeletion(reference, docId)).toBe(true);
    commitEdits(otherTab, ["later"]);
    await otherTab.client["_flushLocalOperations"](docId);
    expect(
      otherTab.client.getDocObserver({ id: docId, type: "test" }).getSnapshot(),
    ).toStrictEqual(deleted(docId));
    await otherTab.assertIDBDoc();
    expect(await hasStoredDeletion(otherTab, docId)).toBe(true);
  });
});

test.each(["request", "response"] as const)(
  "a delayed sync %s cannot recreate a deleted document or restore edits",
  async (stage) => {
    await testWrapper(async ({ docId, reference }) => {
      await reference.loadDoc();
      commitEdits(reference, ["original"]);
      await reference.assertIDBDoc({ doc: ["original"], ops: [] });
      const held = reference.holdNextSyncRequest(stage);
      try {
        commitEdits(reference, ["late"]);
        await held.captured;
        await commands.deleteServerDoc(docId);
        const query = reference.client.getDocObserver({
          id: docId,
          type: "test",
        });
        await expect.poll(query.getSnapshot).toStrictEqual(deleted(docId));
        held.release();
        await reference.client["_syncQueue"].get(docId)?.settled;
        expect(query.getSnapshot()).toStrictEqual(deleted(docId));
        await reference.assertIDBDoc();
      } finally {
        held.restore();
      }
    });
  },
);

test("a sync response discovers a marker persisted by another tab without a broadcast", async () => {
  await testWrapper(async ({ reference, otherTab, docId }) => {
    await reference.loadDoc();
    await expect.poll(() => reference.client["_syncQueue"].size).toBe(0);
    const events: string[] = [];
    reference.client.on("deletion", (event) => events.push(event.status));
    const held = reference.holdNextSyncRequest("response");
    try {
      commitEdits(reference, ["late"]);
      await held.captured;
      const { provider } = await otherTab.client["_localPromise"];
      await provider.transaction("readwrite", async (ctx) => {
        await ctx.deleteSerializedDoc({ docId });
        const batches = await ctx.getOperations({ docId });
        await ctx.deleteOperations({ docId, ids: batches.map(({ id }) => id) });
      });
      held.release();
      await reference.client["_syncQueue"].get(docId)?.settled;
      expect(events).toStrictEqual(["deleted"]);
      expect(
        reference.client
          .getDocObserver({ id: docId, type: "test" })
          .getSnapshot(),
      ).toStrictEqual(deleted(docId));
      await reference.assertIDBDoc();
      expect(await hasStoredDeletion(reference, docId)).toBe(true);
    } finally {
      held.restore();
    }
  });
});

test("an offline worker reads the terminal marker instead of opening an old document", async () => {
  await testWrapper(async ({ reference, docId }) => {
    await reference.loadDoc();
    await expect.poll(() => reference.client["_syncQueue"].size).toBe(0);
    await commands.deleteServerDoc(docId);
    await expect
      .poll(
        reference.client.getDocObserver({ id: docId, type: "test" })
          .getSnapshot,
      )
      .toStrictEqual(deleted(docId));
    const { identity } = await reference.client["_localPromise"];
    await seedMetadata(identity.userId, crypto.randomUUID());
    expect(
      await runWorkerClient({ token: "offline", docId, offline: true }),
    ).toMatchObject({ status: "success", docId, deleted: true });
  });
});
