/* eslint-disable no-restricted-imports -- it is not a test: each demo says its mode */
import {
  crdt,
  Doc,
  type JsonDoc,
  type Operations,
  ordered,
} from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical";
import { LinkNode } from "@lexical/link";
import {
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  ListItemNode,
  ListNode,
  registerList,
} from "@lexical/list";
import {
  $createHeadingNode,
  HeadingNode,
  QuoteNode,
  registerRichText,
} from "@lexical/rich-text";
import { $setBlocksType } from "@lexical/selection";
import {
  $createParagraphNode,
  $getSelection,
  createEditor,
  type ElementNode,
  FORMAT_TEXT_COMMAND,
  INDENT_CONTENT_COMMAND,
  type Klass,
  type LexicalEditor,
  type LexicalNode,
  OUTDENT_CONTENT_COMMAND,
  REDO_COMMAND,
  UNDO_COMMAND,
} from "lexical";

import demo from "virtual:demo";

/** What a demo module exports by default. */
export type StageDemo = {
  /**
   * The mode of the document, `ordered` if it is left out. In `crdt`, random
   * ids decide some conflicts: a take can end in another way than the last.
   */
  mode?: "ordered" | "crdt";
  /** The content of the document at the start, written by the first person. */
  $content: () => void;
  /** The buttons that the demo needs, by their label. All without it. */
  toolbar?: string[];
  people: StagePerson[];
};

export type StagePerson = {
  name: string;
  /** What is different about them, as "older version of the app". */
  note?: string;
  /** Node classes of their app, besides the ones of Lexical. */
  nodes?: Klass<LexicalNode>[];
  /** Buttons of their app. `$run` edits their editor. */
  buttons?: { label: string; $run: () => void }[];
};

type Peer = {
  doc: Doc;
  editor: LexicalEditor;
  /** What they did while offline. */
  sent: Operations[];
  root: HTMLElement;
  person: StagePerson;
  close: () => void;
};

const mode = demo.mode ?? "ordered";
const TYPE = "demo";
const config = {
  ...createLexicalDocNodeConfig({
    type: TYPE,
    mode: mode === "crdt" ? crdt() : ordered(),
    undoManager: { maxUndoSteps: 100 },
  }),
  id: "01kc52hq510g6y44jhq0wqrjb3",
};

const element = (selector: string) => {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`${selector} is not in the page`);
  return found;
};

let isOnline = true;
/** The peer whose document is taking changes of others. */
let receiving: Peer | undefined;

function receive(peer: Peer, batch: Operations) {
  receiving = peer;
  peer.doc.applyOperations(batch, { skipUndo: true });
  peer.doc.forceCommit();
  receiving = undefined;
}

/** Opens `json` in the editor of a person, as their app does. */
function open(
  person: StagePerson,
  root: HTMLElement,
  json: JsonDoc,
  onChange: (peer: Peer, batch: Operations) => void,
): Peer {
  const doc = Doc.fromJSON(config, json);
  const editor = createEditor({
    nodes: [
      HeadingNode,
      QuoteNode,
      LinkNode,
      ListNode,
      ListItemNode,
      ...(person.nodes ?? []),
    ],
    theme: {
      text: { bold: "bold", italic: "italic" },
      list: { nested: { listitem: "nested" } },
    },
    onError: (error) => {
      throw error;
    },
  });
  editor.setRootElement(root);
  const closers = [
    registerRichText(editor),
    registerList(editor),
    syncLexicalWithDoc(editor, doc),
  ];
  const peer: Peer = {
    doc,
    editor,
    sent: [],
    root,
    person,
    close: () => {
      for (const close of closers) close();
      editor.setRootElement(null);
    },
  };
  doc.onChange(({ operations }) => {
    if (receiving !== peer) onChange(peer, operations);
  });
  return peer;
}

const setBlock = ($create: () => ElementNode) => () =>
  $setBlocksType($getSelection(), $create);

/** The buttons that every person has: what each one does to the editor. */
const TOOLBAR: [label: string, run: (editor: LexicalEditor) => void][] = [
  ["Text", (editor) => editor.update(setBlock($createParagraphNode))],
  ["H1", (editor) => editor.update(setBlock(() => $createHeadingNode("h1")))],
  ["H2", (editor) => editor.update(setBlock(() => $createHeadingNode("h2")))],
  ["Bold", (editor) => editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold")],
  ["Italic", (editor) => editor.dispatchCommand(FORMAT_TEXT_COMMAND, "italic")],
  [
    "Bullets",
    (editor) =>
      editor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined),
  ],
  [
    "Numbers",
    (editor) => editor.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined),
  ],
  [
    "Indent",
    (editor) => editor.dispatchCommand(INDENT_CONTENT_COMMAND, undefined),
  ],
  [
    "Outdent",
    (editor) => editor.dispatchCommand(OUTDENT_CONTENT_COMMAND, undefined),
  ],
  ["Undo", (editor) => editor.dispatchCommand(UNDO_COMMAND, undefined)],
  ["Redo", (editor) => editor.dispatchCommand(REDO_COMMAND, undefined)],
];

function button(label: string, onClick: () => void) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  // The editor keeps its selection.
  node.addEventListener("mousedown", (event) => event.preventDefault());
  node.addEventListener("click", onClick);
  return node;
}

/** The panel of a person: their name, their buttons and their editor. */
function createPanel(person: StagePerson, index: number) {
  const panel = document.createElement("section");
  panel.setAttribute("aria-label", person.name);
  const top = document.createElement("div");
  top.className = "person";
  const name = document.createElement("h2");
  name.textContent = person.name;
  const note = document.createElement("span");
  note.className = "note";
  note.textContent = person.note ?? "";
  top.append(
    name,
    note,
    button("Reload", () => reload(index)),
  );
  const toolbar = document.createElement("div");
  toolbar.className = "toolbar";
  toolbar.setAttribute("role", "toolbar");
  const editorOf = () => peerAt(index).editor;
  for (const [label, run] of TOOLBAR)
    if (demo.toolbar?.includes(label) ?? true)
      toolbar.append(button(label, () => run(editorOf())));
  for (const { label, $run } of person.buttons ?? [])
    toolbar.append(button(label, () => editorOf().update($run)));
  const root = document.createElement("div");
  root.className = "editor";
  root.contentEditable = "true";
  root.spellcheck = false;
  root.setAttribute("role", "textbox");
  root.setAttribute("aria-multiline", "true");
  root.setAttribute("aria-label", `Editor of ${person.name}`);
  panel.append(top, toolbar, root);
  element("main").append(panel);
  return root;
}

/** The document at the start: the first person writes it. */
function createStart() {
  const [author] = demo.people;
  if (!author) throw new Error("The demo has no people");
  const root = document.createElement("div");
  root.contentEditable = "true";
  const empty = Doc.fromJSON(config, [TYPE, {}]).toJSON();
  const peer = open(author, root, empty, () => undefined);
  peer.editor.update(demo.$content, { discrete: true });
  const json = peer.doc.toJSON();
  peer.close();
  return json;
}

/** The document that the server has. */
const server = Doc.fromJSON(config, createStart());
/** The document that all had when they went offline. */
let start = server.toJSON();

/** An edit of a person: the server gets it, and then the other people. */
function send(from: Peer, batch: Operations) {
  if (!isOnline) {
    from.sent.push(batch);
    return;
  }
  server.applyOperations(batch);
  server.forceCommit();
  for (const peer of peers) if (peer !== from) receive(peer, batch);
}

const peers = demo.people.map((person, index) =>
  open(person, createPanel(person, index), server.toJSON(), send),
);

function peerAt(index: number) {
  const peer = peers[index];
  if (!peer) throw new Error(`There is no person ${index}`);
  return peer;
}

/** A person loads the page again. */
function reload(index: number) {
  // What they did offline is not in the server yet.
  if (!isOnline) return;
  const { person, root, close } = peerAt(index);
  close();
  peers[index] = open(person, root, server.toJSON(), send);
}

function setOnline(value: boolean) {
  isOnline = value;
  document.body.classList.toggle("offline", !value);
  element("#status").textContent = value
    ? "Online: changes arrive at once"
    : "Offline: nobody sees the others";
  element("#connection").textContent = value ? "Go offline" : "Reconnect";
}

/**
 * All connect again. The server gets what each one did, in the order of the
 * people. In `crdt()` each one applies what the others did. In `ordered()`,
 * who is not the first one applies their own changes again after the ones
 * that the server got before, as DocSync does.
 */
function reconnect() {
  const sent = peers.map((peer) => peer.sent.splice(0));
  for (const batch of sent.flat()) {
    server.applyOperations(batch);
    server.forceCommit();
  }
  peers.forEach((peer, index) => {
    const isFirst = sent.slice(0, index).flat().length === 0;
    if (mode === "crdt" || isFirst) {
      const others = sent.filter((_, author) => author !== index);
      for (const batch of others.flat()) receive(peer, batch);
      return;
    }
    peer.close();
    const rebased = open(peer.person, peer.root, start, send);
    peers[index] = rebased;
    for (const batch of sent.flat()) receive(rebased, batch);
  });
}

element("#connection").addEventListener("mousedown", (event) =>
  event.preventDefault(),
);
element("#connection").addEventListener("click", () => {
  if (isOnline) start = server.toJSON();
  else reconnect();
  setOnline(!isOnline);
});
setOnline(true);
