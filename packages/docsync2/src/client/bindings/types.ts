export type TransactionFlags = { skipUndo?: boolean };

export type DocBinding<
  D extends object = object,
  S extends object = object,
  O extends object = object,
> = {
  create(type: string, id: string): { doc: D; docId: string };
  /** Loads a stored document. `docId` is the id it is stored with. */
  deserialize(serializedDoc: S, docId: string): D;
  serialize(doc: D): S;
  onChange(
    doc: D,
    cb: (ev: { operations: O; flags?: TransactionFlags }) => void,
  ): void | (() => void);
  applyOperations(doc: D, operations: O, flags?: TransactionFlags): void;
  // dispose(doc: D): void;
  // In this DocSync rewrite we have not found evidence that this is needed yet.
  // Once TanStack removes docs from query data, no strong references remain and
  // docs can be garbage-collected. GC.test.ts was added to detect possible regression.
};
