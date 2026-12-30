import type { DocBinding } from "@docukit/docsync";
import { expect } from "vitest";
import {
  createClientWithConfig,
  createTestToken,
  getTestServerUrl,
} from "../utils.js";

/**
 * A document that only appends letters. DocNode ignores an operation that it
 * already has, but DocSync cannot count on that: here a batch applied twice,
 * or out of order, shows.
 */
type Letters = { letters: string };

const lettersBinding: DocBinding<Letters, Letters, Letters> = {
  create: (_type, docId = "") => ({ doc: { letters: "" }, docId }),
  serialize: ({ letters }) => ({ letters }),
  deserialize: ({ letters }) => ({ letters }),
  // The devices below report their own edits.
  onChange: () => undefined,
  applyOperations: (doc, { letters }) => {
    doc.letters += letters;
  },
  dispose: () => undefined,
};

export type LettersDevice = Awaited<ReturnType<typeof openLettersDevice>>;

/** A tab of `userId` with the document open and subscribed. */
export const openLettersDevice = async (docId: string, userId: string) => {
  const client = await createClientWithConfig({
    url: getTestServerUrl(),
    userId,
    deviceId: `device-of-${userId}`,
    token: createTestToken(userId),
    docBinding: lettersBinding,
  });
  client["_collabMaxDebounce"] = 0;
  client["_singleClientMaxDebounce"] = 0;
  const { provider } = await client["_localPromise"];
  const observer = client.getDocObserver({
    type: "test",
    id: docId,
    createIfMissing: true,
  });
  const close = observer.subscribe(() => undefined);
  const stored = () =>
    provider.transaction("readonly", async (ctx) => {
      const copy = await ctx.getSerializedDoc({ docId });
      const pending = await ctx.getOperations({ docId });
      return {
        letters: copy?.serializedDoc.letters,
        clock: copy?.clock,
        pending: pending
          .flatMap((batch) => batch.operations)
          .map(({ letters }) => letters),
      };
    });
  const live = () => observer.getSnapshot().data?.doc?.letters;

  const device = {
    client,
    live,
    stored,
    type: (letters: string) => {
      const doc = observer.getSnapshot().data?.doc;
      if (!doc) throw new Error("Doc not loaded");
      doc.letters += letters;
      client.onLocalOperations({ docId, operations: [{ letters }] });
    },
    /** Connected, subscribed, and with nothing left to send. */
    settled: () =>
      expect
        .poll(async () => ({
          subscribed:
            client["_socket"].connected &&
            client["_docsCache"].get(docId)?.stream?.generation ===
              client["_connectionGeneration"],
          syncing: client["_syncQueue"].size,
          unsaved: client["_localOpsBatchState"].size,
          pending: (await stored()).pending,
        }))
        .toStrictEqual({
          subscribed: true,
          syncing: 0,
          unsaved: 0,
          pending: [],
        }),
    /** Shows `letters`, and would show them after a reload. */
    shows: (letters: string) =>
      expect
        .poll(async () => ({
          live: live(),
          stored: (await stored()).letters,
          pending: (await stored()).pending,
        }))
        .toStrictEqual({ live: letters, stored: letters, pending: [] }),
    /** Stores a newer copy, as a sibling tab does after a snapshot. */
    storeCopy: ({ letters, clock }: { letters: string; clock: number }) =>
      provider.transaction("readwrite", (ctx) =>
        ctx.saveSerializedDoc({ docId, serializedDoc: { letters }, clock }),
      ),
    disconnect: () => client.disconnect(),
    connect: () => client.connect(),
    leave: () => {
      close();
      client.disconnect();
      client["_bcHelper"]?.close();
    },
  };
  await device.settled();
  return device;
};
