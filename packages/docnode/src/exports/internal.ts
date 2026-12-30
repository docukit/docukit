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
  letterId as _INTERNAL_letterId,
  letterOf as _INTERNAL_letterOf,
  letterRuns as _INTERNAL_letterRuns,
  lettersIn as _INTERNAL_lettersIn,
  nextLetter as _INTERNAL_nextLetter,
  valuesOf as _INTERNAL_valuesOf,
} from "../text/letterIds.js";
