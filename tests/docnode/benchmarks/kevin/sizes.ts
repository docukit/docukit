import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import * as v from "valibot";
import type { Crdt, CrdtFactory } from "./crdts.js";
import type { Row } from "./rows.js";
import { withSeededIds } from "./seeded.js";

/**
 * The size columns of a row: the update stream (bytes per update,
 * uncompressed) and the stored document (gzip and uncompressed).
 */
export const Sizes = v.object({
  updates: v.number(),
  bytes: v.number(),
  bytesPerUpdate: v.number(),
  docGzip: v.number(),
  docRaw: v.number(),
});
export type Sizes = v.InferOutput<typeof Sizes>;

export const storedSizes = (stored: Uint8Array) => ({
  docGzip: gzipSync(stored, { level: 9 }).length,
  docRaw: stored.length,
});

/**
 * Runs a row and measures it like the sizes pass of `bench/kevin-fair`
 * (README rules 9 and 14). The stream is each distinct update delivered with
 * `applyUpdate`; B4 has one replica and delivers nothing, so its stream is
 * what that replica emits. The stored document is the first one saved.
 */
export function measureRow(row: Row, factory: () => CrdtFactory): Sizes {
  return withSeededIds(() => {
    const inner = factory();
    const delivered = new Set<Uint8Array>();
    let emitted = { updates: 0, bytes: 0 };
    let stored: Uint8Array | undefined;
    const wrap = (crdt: Crdt): Crdt => ({
      ...crdt,
      applyUpdate: (update) => {
        delivered.add(update);
        crdt.applyUpdate(update);
      },
      getEncodedState: () => {
        const state = crdt.getEncodedState();
        stored ??= state;
        return state;
      },
    });
    row.run({
      name: inner.name,
      create: (onUpdate) =>
        wrap(
          inner.create((update) => {
            emitted = {
              updates: emitted.updates + 1,
              bytes: emitted.bytes + update.length,
            };
            onUpdate(update);
          }),
        ),
      load: (onUpdate, state) => wrap(inner.load(onUpdate, state)),
    });
    const stream = delivered.size
      ? {
          updates: delivered.size,
          bytes: [...delivered].reduce((sum, update) => sum + update.length, 0),
        }
      : emitted;
    if (!stored) throw new Error(`${row.id} saved no document`);
    return {
      ...stream,
      bytesPerUpdate: stream.bytes / stream.updates,
      ...storedSizes(stored),
    };
  });
}

/**
 * What a snapshot keeps: the exact bytes of the stream, so a change of one
 * byte shows, and bytes per update rounded, to read it like the tables.
 */
export const snapshotOf = ({ bytesPerUpdate, ...sizes }: Sizes) => ({
  ...sizes,
  bytesPerUpdate: Math.round(bytesPerUpdate * 100) / 100,
});

// Yjs is measured only on demand (`yjs.test.ts`), and saved in these files.
const SavedSizes = v.record(
  v.string(),
  v.record(
    v.string(),
    v.object({
      updates: v.optional(v.number()),
      bytes: v.optional(v.number()),
      bytesPerUpdate: v.optional(v.number()),
      docGzip: v.number(),
      docRaw: v.number(),
    }),
  ),
);
export const yjsFile = (rows: string) =>
  new URL(`__snapshots__/yjs-${rows}.json`, import.meta.url).pathname;
export const savedYjs = (rows: string) => {
  const json: unknown = JSON.parse(readFileSync(yjsFile(rows), "utf8"));
  return v.parse(SavedSizes, json);
};
