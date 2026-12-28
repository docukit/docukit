export type {
  Json,
  JsonDoc,
  DocConfig,
  StateDefinition,
  NodeDefinition,
  StateRecord,
  DeepImmutable,
  Diff,
  JsonDocNode,
  DefaultStateMethods,
  Extension,
  ChangeEvent,
  TransactionFlags,
  NodeIdGenerator,
  UndoManagerConfig,
} from "../types.js";
export { defineNode } from "../utils.js";
export { boolean, number, string, defineState } from "../stateDefinitions.js";
export { text } from "../text/index.js";
export type { TextMethods } from "../text/methods.js";
export { ordered } from "../modes/ordered/index.js";
export { crdt } from "../modes/crdt/index.js";
export {
  operationsSince,
  versionOf,
  type Version,
} from "../modes/crdt/since.js";
export type { Mode } from "../modes/mode.js";
export type { Operations } from "../operations.js";
export type { UndoHistory } from "../undoManager.js";
export { Doc, DocNode } from "../main.js";
