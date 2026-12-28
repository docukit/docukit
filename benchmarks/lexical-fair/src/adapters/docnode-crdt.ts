// Subject: DocNode + docnode-lexical of one tree, with documents of `mode: crdt()` (sync without a central order): the
// adapter of `docnode.ts` with `crdt()` in its config. Only for trees that export `crdt`.
import * as DocNode from "@docukit/docnode";

import { baseConfig, createSubject } from "./docnode.ts";

export const subject = createSubject({ ...baseConfig, mode: DocNode.crdt() });
