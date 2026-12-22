export { Doc, DocNode } from "../main.js";
export {
  type Json,
  type JsonDoc,
  type DocConfig,
  type StateDefinition,
  type NodeDefinition,
  type StateRecord,
  type DeepImmutable,
  type Diff,
  type JsonDocNode,
  type DefaultStateMethods,
  type Extension,
  type ChangeEvent,
  type TransactionFlags,
  type NodeIdGenerator,
  type UndoManagerConfig,
} from "../types.js";
export { defineNode } from "../utils.js";
export { boolean, number, string, defineState } from "../stateDefinitions.js";
export { text } from "../text/index.js";
export type { TextMethods } from "../text/methods.js";
export { ordered } from "../modes/ordered/index.js";
export { crdt } from "../modes/crdt/index.js";
export type { Mode } from "../modes/mode.js";
export type { Operations } from "../operations.js";
export type { UndoHistory } from "../undoManager.js";
