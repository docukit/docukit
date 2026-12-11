// Node 26 APIs the scripts use and the repo's @types/node (22) does not have. @types/node 26 has them all; the repo
// keeps 22 for the packages, so only these parts are declared here.

/** The experimental `node:ffi`: only what icount.ts uses. */
declare module "node:ffi" {
  type Definitions = {
    thread_selfcounts: {
      arguments: readonly ["int32", "buffer", "uint64"];
      return: "int32";
    };
  };
  /** Loads a shared library and wraps the functions it declares. */
  export function dlopen(
    path: string,
    definitions: Definitions,
  ): {
    functions: {
      thread_selfcounts(flavor: number, buffer: Buffer, size: bigint): number;
    };
  };
}

declare module "v8" {
  interface HeapInfo {
    /** Bytes allocated since the process started (Node 26). heap-preload.ts uses it. */
    total_allocated_bytes: number;
  }
}
