import {
  crdt,
  Doc,
  type DocConfig,
  type DocNode,
  type Operations,
} from "@docukit/docnode";
import {
  config,
  first,
  paragraph,
  paragraphs,
  textDoc,
} from "../text/utils.js";

/** A setup of paragraphs with `values`. */
export const paragraphsOf =
  (...values: string[]) =>
  (doc: Doc) => {
    for (const value of values) paragraph(doc, value);
  };

/** The texts of the paragraphs of `doc`. */
export const bodiesOf = (doc: Doc) =>
  paragraphs(doc).map((node) => node.state.body);

export const undoManager = { maxUndoSteps: 20, mergeInterval: 0 };

/** An empty document of `crdt()` with undo. */
export const crdtDoc = () => textDoc({ undoManager }, true);

/** `doc` saved and loaded again, with undo. */
export const withHistory = (doc: Doc, mergeInterval = 0) => {
  const undo = { ...undoManager, mergeInterval };
  const loaded = Doc.fromJSON(
    { ...config, mode: crdt(), id: doc.root.id, undoManager: undo },
    doc.toJSON(),
  );
  loaded.forceCommit();
  return loaded;
};

/** The children of `doc`'s root. */
export const nodesOf = (doc: Doc) => {
  const nodes: DocNode[] = [];
  doc.root.children().forEach((node) => nodes.push(node));
  return nodes;
};

/** `doc` saved and loaded again, with `options`. */
export const reloadedWith = (doc: Doc, options: Partial<DocConfig>) =>
  Doc.fromJSON(
    { ...config, ...options, mode: crdt(), id: doc.root.id },
    doc.toJSON(),
  );

/** One paragraph, then its title: a value newer than its insert. */
export const titled = (doc: Doc) => {
  paragraph(doc);
  doc.forceCommit();
  first(doc).state.title.set("orig");
};

/** A batch with `head` and `rows` as they come, whatever their shape. */
export const batch = (head: unknown, ...rows: unknown[]): Operations => {
  const parts: Operations = [""];
  [head, ...rows].forEach((part, at) => Reflect.set(parts, at, part));
  return parts;
};
