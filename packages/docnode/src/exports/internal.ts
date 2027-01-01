// Internal exports: for DocuKit's tests and packages, not for apps.
export {
  decodeOperations as _INTERNAL_decodeOperations,
  encodeOperations as _INTERNAL_encodeOperations,
} from "../wire.js";
export { mergeOperations as _INTERNAL_mergeOperations } from "../operations.js";
export { isText as _INTERNAL_isText } from "../text/index.js";
export { decodeCrdtOperations as _INTERNAL_decodeCrdtOperations } from "../modes/crdt/wire.js";
export { readColumn as _INTERNAL_readColumn } from "../columns.js";
export {
  changedKeys as _INTERNAL_changedKeys,
  isChanging as _INTERNAL_isChanging,
  keepsDeleted as _INTERNAL_keepsDeleted,
  letterCodeAt as _INTERNAL_letterCodeAt,
  letterId as _INTERNAL_letterId,
  nextStep as _INTERNAL_nextStep,
  parseLetterId as _INTERNAL_parseLetterId,
  runAt as _INTERNAL_runAt,
  textChanges as _INTERNAL_textChanges,
} from "../text/reader.js";
