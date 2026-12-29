// One measured process for one library (`node --expose-gc child.mjs docnode|yjs <trace>`). It prints its numbers as JSON; see
// README.md for what each one is. run.ts bundles it and starts it.
import { Doc, defineNode, ordered, text, type JsonDoc } from "@docukit/docnode";
import {
  docNodeExplorer,
  explorerConfig,
  File,
  Folder,
  yjs13Explorer,
} from "docnode-tests/docnode/benchmarks/kevin/explorer.ts";
import { editingTrace } from "docnode-tests/docnode/benchmarks/kevin/trace.ts";
import * as v from "valibot";
import * as Y from "yjs";

const { positions, deletes, inserts, finalText } = editingTrace(
  process.argv[3],
);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a user does with a document: `open` also reads its whole content, and returns how to save it. */
type Document = {
  stored: () => Uint8Array;
  open: (stored: Uint8Array) => Opened;
};
type Opened = { save: () => Uint8Array };
type Editor = {
  insert: (index: number, letters: string) => void;
  delete: (index: number, length: number) => void;
  get: () => string;
  save: () => Uint8Array;
};
type Library = {
  createEditor: (send: (update: Uint8Array) => void) => Editor;
  openPaper: (stored: Uint8Array) => Opened;
  explorer: Document;
};

function check(read: unknown, expected: unknown) {
  if (read !== expected)
    throw new Error("the document is not the expected one");
}

// ---------------------------------------------------------------- DocNode

const Root = defineNode({ type: "paper", state: { body: text() } });
const paperConfig = {
  type: "paper",
  mode: ordered(),
  extensions: [{ nodes: [Root] }],
};
// The id is not in the saved document: the app has it next to it.
const id = "01kc52hq510g6y44jhq0wqrjb3";
/** Only its type: `Doc.fromJSON` checks the rest. */
const SavedDoc = v.custom<JsonDoc>(Array.isArray);
const encode = (json: unknown) => encoder.encode(JSON.stringify(json));
const bodyOf = (doc: Doc) => {
  if (!doc.root.is(Root)) throw new Error("the root is not the paper");
  return doc.root.state.body;
};
function openDoc(
  config: typeof paperConfig | typeof explorerConfig,
  stored: Uint8Array,
) {
  const json = v.parse(SavedDoc, JSON.parse(decoder.decode(stored)));
  const doc = Doc.fromJSON({ ...config, id }, json);
  return {
    doc,
    save: () => {
      doc.forceCommit();
      return encode(doc.toJSON());
    },
  };
}

const docnode: Library = {
  createEditor: (send) => {
    const doc = new Doc(paperConfig);
    doc.onChange(({ operations }) => send(encode(operations)));
    const body = bodyOf(doc);
    return {
      insert: (index, letters) => {
        body.insert(index, letters);
        doc.forceCommit();
      },
      delete: (index, length) => {
        body.delete(index, length);
        doc.forceCommit();
      },
      get: () => body.get(),
      save: () => encode(doc.toJSON()),
    };
  },
  openPaper: (stored) => {
    const opened = openDoc(paperConfig, stored);
    check(bodyOf(opened.doc).get().length, finalText.length);
    return opened;
  },
  explorer: {
    stored: docNodeExplorer,
    open: (stored) => {
      const opened = openDoc(explorerConfig, stored);
      let nodes = 0;
      opened.doc.root.descendants().forEach((node) => {
        if (node.is(Folder) || node.is(File)) node.state.title.get();
        nodes++;
      });
      check(nodes, 2002);
      return opened;
    },
  },
};

// ---------------------------------------------------------------- Yjs

function openYDoc(stored: Uint8Array) {
  const doc = new Y.Doc();
  Y.applyUpdateV2(doc, stored);
  return { doc, save: () => Y.encodeStateAsUpdateV2(doc) };
}

const yjs: Library = {
  createEditor: (send) => {
    const doc = new Y.Doc();
    // V1, the format that Yjs's providers send. V2 is smaller for a whole
    // document, but for one edit it is bigger and twice as slow.
    doc.on("update", (update) => send(update));
    const body = doc.getText("body");
    return {
      insert: (index, letters) => body.insert(index, letters),
      delete: (index, length) => body.delete(index, length),
      get: () => body.toJSON(),
      save: () => Y.encodeStateAsUpdateV2(doc),
    };
  },
  openPaper: (stored) => {
    const opened = openYDoc(stored);
    check(opened.doc.getText("body").toJSON().length, finalText.length);
    return opened;
  },
  explorer: {
    stored: yjs13Explorer,
    open: (stored) => {
      const opened = openYDoc(stored);
      let nodes = 0;
      const read = (parent: Y.XmlFragment) => {
        for (const child of parent.toArray()) {
          if (!(child instanceof Y.XmlElement)) continue;
          child.getAttribute("title");
          nodes++;
          read(child);
        }
      };
      read(opened.doc.getXmlFragment("root"));
      check(nodes, 2002);
      return opened;
    },
  },
};

// ---------------------------------------------------------------- what is measured

function timed<T>(run: () => T) {
  const start = performance.now();
  const result = run();
  return { ms: performance.now() - start, result };
}

/** The heap after everything that is not used is freed. */
async function heap() {
  const { gc } = globalThis;
  if (!gc) throw new Error("run with --expose-gc");
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    gc();
  }
  return process.memoryUsage().heapUsed;
}

async function measureDocument(stored: Uint8Array, open: Document["open"]) {
  // The first time in the process: what a user waits for.
  const firstOpen = timed(() => open(stored)).ms;
  for (let i = 0; i < 20; i++) open(stored);
  const warmOpen = timed(() => {
    for (let i = 0; i < 100; i++) open(stored);
  });
  const before = await heap();
  const opened = open(stored);
  const memory = (await heap()) - before;
  return {
    firstOpenMs: firstOpen,
    warmOpenMs: warmOpen.ms / 100,
    memoryKB: memory / 1000,
    savedKB: opened.save().length / 1000,
  };
}

function writePaper({ createEditor }: Library) {
  let bytes = 0;
  const editor = createEditor((update) => {
    bytes += update.length;
  });
  let index = 0;
  for (let i = 0; i < positions.length; i++) {
    index += positions[i]!;
    if (deletes[i]! > 0) editor.delete(index, deletes[i]!);
    if (inserts[i]) editor.insert(index, inserts[i]!);
  }
  check(editor.get(), finalText);
  return { stored: editor.save(), bytes };
}

const library = process.argv[2] === "docnode" ? docnode : yjs;
const written = timed(() => writePaper(library));
const paper = await measureDocument(written.result.stored, library.openPaper);
const explorer = await measureDocument(
  library.explorer.stored(),
  library.explorer.open,
);
console.log(
  JSON.stringify({
    paper: {
      editsMs: written.ms,
      sentPerEditBytes: written.result.bytes / positions.length,
      ...paper,
    },
    explorer,
  }),
);
