import {
  boolean,
  defineNode,
  defineState,
  string,
  text,
  type Doc,
  type DocConfig,
  type DocNode,
} from "@docukit/docnode";

/**
 * A node that holds text: the root of the document, and each table, row, cell
 * or other element that holds blocks (a CONTAINER).
 *
 * - `t`: all its lines (see `marks.ts`), or only letters if `i`.
 * - `l`: the id of the START of the line of a container. All of the containers
 *   are children of the root, and this says where each one is: to move one is to
 *   move its line.
 * - `additionalState`: its type and props (see `Attrs`). The root also has what
 *   the letters of the whole document say (see `ranges.ts`).
 */
const holderNode = (type: string) =>
  defineNode({
    type,
    state: { t: text(), l: string(""), i: boolean(false) },
    // `unknown`: the immutable type of any JSON is too deep for TypeScript.
    additionalState: defineState({ fromJSON: (json): unknown => json ?? null }),
  });

export const LexicalDocNode = holderNode("f");

export type Holder = DocNode<typeof LexicalDocNode>;

// Check the factory's registration before Lexical clears the editor. A
// document can be bound more than once, including after a React remount.
const roots = new WeakMap<Doc, typeof LexicalDocNode>();

/**
 * What to do with the next change of a document, before it is committed: a
 * document takes a listener for that only while it is made (see `goStep`).
 */
export const beforeCommit = new WeakMap<Doc, () => void>();

/** The root of a document made with `createLexicalDocNodeConfig`. */
export function rootOf(doc: Doc) {
  const { root } = doc;
  const definition = roots.get(doc);
  if (!definition || !root.is(definition))
    throw new Error(
      "Missing Lexical root configuration. Use createLexicalDocNodeConfig({ type, mode: ordered() }).",
    );
  return root;
}

/**
 * Configures the document for `syncLexicalWithDoc` and `DocNodePlugin`. `mode`
 * is required, as in `DocConfig`.
 */
export function createLexicalDocNodeConfig(
  config: Omit<Partial<DocConfig>, "extensions" | "mode"> &
    Pick<DocConfig, "mode">,
): DocConfig {
  const type = config.type ?? "docnode-lexical-flat";
  const root = holderNode(type);
  return {
    ...config,
    type,
    extensions: [
      {
        nodes: [LexicalDocNode, root],
        register(doc) {
          roots.set(doc, root);
          doc.onNormalize(() => beforeCommit.get(doc)?.());
        },
      },
    ],
  };
}
