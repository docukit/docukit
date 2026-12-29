import * as Y14 from "@y/y";
// `benchmarks/speed` runs this without Vitest, so it cannot use `testMode()`.
// eslint-disable-next-line no-restricted-imports
import { Doc, defineNode, string, ordered } from "@docukit/docnode";
import * as Y13 from "yjs";
import { clientId13, clientId14 } from "./seeded.js";

/**
 * A file explorer like Fluski's: a tree of 2,000 folders and files with
 * seeded titles. The same tree for every library: the random numbers are
 * drawn in the same order for all of them.
 */
type TreeNode = {
  type: "active" | "trash" | "folder" | "file";
  title?: string;
  children: TreeNode[];
};

/** Random numbers from 0 to 1, the same ones in every run (mulberry32). */
function randomOf(seed0: number) {
  let seed = seed0;
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Spanish words on purpose: like real titles, they have non-ASCII letters.
const WORDS =
  "informe notas reunión presupuesto diseño proyecto cliente borrador final revisión plan ideas tareas agenda viaje recetas facturas contrato manual guía".split(
    " ",
  );

function explorerTree(): TreeNode[] {
  const random = randomOf(12345);
  const title = () => {
    const words = Array.from(
      { length: 1 + Math.floor(random() * 3) },
      () => WORDS[Math.floor(random() * WORDS.length)]!,
    ).join(" ");
    const year = random() < 0.3 ? ` ${2020 + Math.floor(random() * 7)}` : "";
    return words[0]!.toUpperCase() + words.slice(1) + year;
  };
  const active: TreeNode = { type: "active", children: [] };
  const trash: TreeNode = { type: "trash", children: [] };
  let count = 0;
  const fill = (parent: TreeNode, depth: number) => {
    const n = depth === 0 ? 12 : 3 + Math.floor(random() * 8);
    for (let i = 0; i < n && count < 2000; i++) {
      const isFolder = depth < 3 && random() < 0.35;
      const node: TreeNode = {
        type: isFolder ? "folder" : "file",
        children: [],
      };
      count++;
      node.title = title();
      parent.children.push(node);
      if (isFolder) fill(node, depth + 1);
    }
  };
  while (count < 2000) fill(active, 0);
  return [active, trash];
}

const Active = defineNode({ type: "active", state: {} });
const Trash = defineNode({ type: "trash", state: {} });
export const Folder = defineNode({
  type: "folder",
  state: { title: string("Untitled folder") },
});
export const File = defineNode({ type: "file", state: { title: string("") } });
const DEFINITIONS = {
  active: Active,
  trash: Trash,
  folder: Folder,
  file: File,
};

export const explorerConfig = {
  type: "explorer",
  mode: ordered(),
  extensions: [{ nodes: [Active, Trash, Folder, File] }],
};

/** The stored DocNode document, with DocNode's default ids. */
export function docNodeExplorer(mode = ordered) {
  const doc = new Doc({ ...explorerConfig, mode: mode() });
  // Nodes are created in the same order as in `bench/kevin-fair`, so they
  // get the same ids: the two top-level nodes first, then the rest depth
  // first.
  const create = (item: TreeNode) => {
    const node = doc.createNode(DEFINITIONS[item.type]);
    if (item.title !== undefined && (node.is(Folder) || node.is(File)))
      node.state.title.set(item.title);
    return node;
  };
  const add = (items: TreeNode[]) =>
    items.map((item) => {
      const node = create(item);
      node.append(...add(item.children));
      return node;
    });
  const tree = explorerTree();
  const top = tree.map(create);
  doc.root.append(...top);
  tree.forEach((item, i) => top[i]!.append(...add(item.children)));
  doc.forceCommit();
  return new TextEncoder().encode(JSON.stringify(doc.toJSON()));
}

/** Upstream-style Yjs 13: one `XmlElement` per node, the title an attribute. */
export function yjs13Explorer() {
  const doc = new Y13.Doc();
  doc.clientID = clientId13();
  const add = (parent: Y13.XmlFragment | Y13.XmlElement, items: TreeNode[]) => {
    const elements = items.map((item) => new Y13.XmlElement(item.type));
    parent.insert(0, elements);
    items.forEach((item, i) => {
      if (item.title !== undefined)
        elements[i]!.setAttribute("title", item.title);
      if (item.children.length) add(elements[i]!, item.children);
    });
  };
  doc.transact(() => add(doc.getXmlFragment("root"), explorerTree()));
  return Y13.encodeStateAsUpdateV2(doc);
}

/** Yjs 14: one `Node` per node, the title an attribute. */
export function yjs14Explorer() {
  const doc = new Y14.Doc();
  doc.clientID = clientId14();
  const add = (parent: Y14.Node, items: TreeNode[]) => {
    const nodes = items.map((item) => new Y14.Node(item.type));
    parent.insert(0, nodes);
    items.forEach((item, i) => {
      if (item.title !== undefined) nodes[i]!.setAttr("title", item.title);
      if (item.children.length) add(nodes[i]!, item.children);
    });
  };
  doc.transact(() => add(doc.get("root"), explorerTree()));
  return Y14.encodeStateAsUpdateV2(doc);
}
