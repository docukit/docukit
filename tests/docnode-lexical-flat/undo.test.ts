import {
  SKIP_UNDO_TAG,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical-flat";
import { Doc } from "@docukit/docnode";
import {
  $getRoot,
  CAN_REDO_COMMAND,
  CAN_UNDO_COMMAND,
  COMMAND_PRIORITY_EDITOR,
  COMMAND_PRIORITY_LOW,
  createEditor,
  REDO_COMMAND,
  UNDO_COMMAND,
  type RangeSelection,
} from "lexical";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isCrdt, testMode } from "../utils/mode.js";
import {
  $item,
  $line,
  $list,
  $paragraph,
  $paragraphs,
  $table,
  createPeers,
  editAt,
  redo,
  selected,
  shown,
  shownByAll,
  syncAll,
  typeAt,
  typeKeys,
  undo,
  update,
  type Peer,
} from "./utils.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const enter = (selection: RangeSelection) => void selection.insertParagraph();
const bold = (selection: RangeSelection) => selection.formatText("bold");

describe("undo and redo of each edit", () => {
  test.each<[string, (peer: Peer) => void]>([
    ["typing", (ana) => typeAt(ana, "one|\ntwo\nthree", "!")],
    ["Enter", (ana) => editAt(ana, "one\nt|wo\nthree", enter)],
    [
      "a join",
      (ana) => editAt(ana, "one\n|two\nthree", (x) => x.deleteCharacter(true)),
    ],
    [
      "a delete over lines",
      (ana) => editAt(ana, "o[ne\ntwo\nth]ree", (x) => x.removeText()),
    ],
    ["bold", (ana) => editAt(ana, "[one\ntwo]\nthree", bold)],
    [
      "a move",
      (ana) => update(ana, () => void $line("three").insertAfter($line("one"))),
    ],
    [
      "a list",
      (ana) =>
        update(
          ana,
          () => void $line("two").replace($list("number", "a", "  b")),
        ),
    ],
    [
      "a table",
      (ana) =>
        update(
          ana,
          () =>
            void $line("two").replace(
              $table([
                ["a", "b"],
                ["c", "d"],
              ]),
            ),
        ),
    ],
    ["a line that goes", (ana) => update(ana, () => $line("two").remove())],
    ["all that goes", (ana) => update(ana, () => void $getRoot().clear())],
    [
      "a prop",
      (ana) => update(ana, () => void $line("two").setFormat("center")),
    ],
  ])("%s", (_, edit) => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana] = peers;
    const jsonOf = () => {
      const state = ana!.editor.getEditorState().toJSON();
      syncAll(peers);
      shownByAll(peers);
      return state;
    };
    const before = jsonOf();
    edit(ana!);
    const after = jsonOf();
    expect(after).not.toStrictEqual(before);
    for (let i = 0; i < 2; i++) {
      undo(ana!);
      expect(jsonOf()).toStrictEqual(before);
      redo(ana!);
      expect(jsonOf()).toStrictEqual(after);
    }
  });
});

// One person edits, another one edits in the same place, and the first one
// undoes: what the other one wrote stays.
describe("an undo keeps what another person", () => {
  test.each<[string, (ana: Peer) => void, (bob: Peer) => void, string]>([
    [
      "wrote in the new line",
      (ana) =>
        update(ana, () => void $line("light").insertAfter($paragraph("Hats"))),
      (bob) => typeAt(bob, "Intro\nlight\nHats|\nEnd", " and shoes"),
      "p: Intro\np: light\np:  and shoes\np: End",
    ],
    [
      "wrote after an Enter",
      (ana) => editAt(ana, "Intro\nli|ght\nEnd", enter),
      (bob) => typeAt(bob, "Intro\nli\nght|\nEnd", ", really"),
      "p: Intro\np: light, really\np: End",
    ],
    [
      "wrote between the letters",
      (ana) => typeAt(ana, "Intro\nli|ght\nEnd", "abcd"),
      (bob) => typeAt(bob, "Intro\nliab|cdght\nEnd", "XX"),
      "p: Intro\np: liXXght\np: End",
    ],
    [
      "took out of bold",
      (ana) => editAt(ana, "Intro\n[light]\nEnd", bold),
      (bob) => editAt(bob, "Intro\n[light]\nEnd", bold),
      "p: Intro\np: light\np: End",
    ],
    [
      "wrote after a word that was typed over",
      (ana) => editAt(ana, "Intro\n[lig]ht\nEnd", (x) => x.insertText("AAA")),
      (bob) => typeAt(bob, "Intro\nAAA|ht\nEnd", "BBB"),
      "p: Intro\np: ligBBBht\np: End",
    ],
    [
      "wrote after a word that was typed over some lines",
      (ana) => editAt(ana, "In[tro\nlig]ht\nEnd", (x) => x.insertText("AAA")),
      (bob) => typeAt(bob, "InAAA|ht\nEnd", "BBB"),
      // In `ordered()` the END of the first line was hidden, and it is there.
      isCrdt()
        ? "p: Intro\np: ligBBBht\np: End"
        : "p: IntroBBB\np: light\np: End",
    ],
    [
      "wrote in a line that moved",
      (ana) =>
        update(ana, () => void $line("light").insertAfter($line("Intro"))),
      (bob) => {
        typeAt(bob, "light\nIntro|\nEnd", "!");
        typeAt(bob, "light\nIn|tro!\nEnd", "XX");
        typeAt(bob, "light\n|InXXtro!\nEnd", "«");
      },
      "p: «InXXtro!\np: light\np: End",
    ],
    [
      "wrote in a new table",
      (ana) =>
        update(
          ana,
          () =>
            void $line("light").replace(
              $table([
                ["a", "b"],
                ["c", "d"],
              ]),
            ),
        ),
      (bob) => typeAt(bob, "Intro\na\nb\nc|\nd\nEnd", "BBB"),
      [
        "p: Intro",
        "table:",
        "  tablerow:",
        "    tablecell:",
        "      p: a",
        "    tablecell:",
        "      p: b",
        "  tablerow:",
        "    tablecell:",
        "      p: cBBB",
        "    tablecell:",
        "      p: d",
        "p: End",
      ].join("\n"),
    ],
  ])("%s", (_, ana, bob, expected) => {
    const peers = createPeers(() => $paragraphs("Intro", "light", "End"));
    ana(peers[0]!);
    syncAll(peers);
    bob(peers[1]!);
    syncAll(peers);
    undo(peers[0]!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(expected);
  });

  test("wrote in the new table, which stays: that step is gone", () => {
    const peers = createPeers(() => $paragraphs("a"));
    const [ana, bob] = peers;
    typeAt(ana!, "a|", "!");
    const $insert = () => void $line("a!").insertAfter($table([["b", "c"]]));
    update(ana!, $insert);
    typeAt(ana!, "a!\n|b\nc", "?");
    syncAll(peers);
    typeAt(bob!, "a!\n?b\nc|", "!");
    syncAll(peers);
    const table =
      "table:\n  tablerow:\n    tablecell:\n      p: b\n    tablecell:\n      p: c!";
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`p: a!\n${table}`);
    // This one changes nothing.
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`p: a!\n${table}`);
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`p: a\n${table}`);
    expect(ana!.doc.undoManager.canUndo()).toBe(false);
    redo(ana!);
    redo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`p: a!\n${table.replace("p: b", "p: ?b")}`);
  });

  // The way back, and again: nothing that Bob wrote moves or goes.
  test("wrote, also after a redo and one more undo", () => {
    const peers = createPeers(() => $paragraphs("one two", "three"));
    const [ana, bob] = peers;
    editAt(ana!, "one [two]\nthree", (x) => x.insertText("AAA"));
    update(ana!, () => void $line("one AAA").insertBefore($line("three")));
    syncAll(peers);
    typeAt(bob!, "three\none AAA|", " BBB");
    syncAll(peers);
    for (let i = 0; i < 2; i++) {
      undo(ana!);
      syncAll(peers);
      expect(shownByAll(peers)).toBe("p: one AAA BBB\np: three");
      undo(ana!);
      syncAll(peers);
      expect(shownByAll(peers)).toBe("p: one two BBB\np: three");
      redo(ana!);
      syncAll(peers);
      expect(shownByAll(peers)).toBe("p: one AAA BBB\np: three");
      redo(ana!);
      syncAll(peers);
      expect(shownByAll(peers)).toBe("p: three\np: one AAA BBB");
    }
  });
});

test("what is typed after an undo has the format that the caret had", () => {
  const [ana] = createPeers(() => $paragraphs("one"));
  editAt(ana!, "one|", (selection) => {
    selection.formatText("bold");
    selection.setStyle("color: red;");
  });
  typeKeys(ana!, "!");
  undo(ana!);
  typeKeys(ana!, "?");
  expect(shown(ana!)).toBe("p: one[bold color: red;]?[/]");
});

test("an undo of a table, whose line cannot go", () => {
  const peers = createPeers(() => $paragraphs("a"));
  const [ana, bob] = peers;
  update(ana!, () => $getRoot().append($table([["b"]]), $paragraph("c")));
  syncAll(peers);
  update(bob!, () => void $line("a").insertBefore($line("c")));
  syncAll(peers);
  undo(ana!);
  syncAll(peers);
  // In `ordered()` letters that were typed at once all stay, if somebody put the
  // last ones before the first ones: the table is an empty line then.
  expect(shownByAll(peers)).toBe(isCrdt() ? "p: a" : "p: c\np: a\np:");
});

test("an item that is empty again has the look that it had", () => {
  const $build = () => {
    const list = $list("bullet", "a", "");
    $getRoot().append(list);
    $item("").setTextStyle("color: red;").clear();
  };
  const [ana] = createPeers($build, { count: 1 });
  const style = () =>
    ana!.editor.getEditorState().read(() => $item("").getTextStyle());
  typeAt(ana!, "a\n|", "b");
  undo(ana!);
  expect(shown(ana!)).toBe("bullet:\n  1. a\n  2.");
  expect(style()).toBe("color: red;");
});

test("an update with `SKIP_UNDO_TAG` is not a step", () => {
  const peers = createPeers(() => $paragraphs("one"));
  const [ana] = peers;
  typeAt(ana!, "one|", "!");
  ana!.editor.update(() => void $getRoot().append($paragraph("two")), {
    discrete: true,
    tag: SKIP_UNDO_TAG,
  });
  undo(ana!);
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: one\np: two");
});

describe("the commands of the editor", () => {
  test("undo and redo, and say when they can", () => {
    const [ana] = createPeers(() => $paragraphs("one"));
    const { editor } = ana!;
    const said: string[] = [];
    for (const [name, command] of [
      ["undo", CAN_UNDO_COMMAND],
      ["redo", CAN_REDO_COMMAND],
    ] as const)
      editor.registerCommand(
        command,
        (can) => {
          said.push(`${name} ${String(can)}`);
          return false;
        },
        COMMAND_PRIORITY_LOW,
      );
    // Nothing to undo: the command is for who comes after.
    expect(editor.dispatchCommand(UNDO_COMMAND, undefined)).toBe(false);
    typeAt(ana!, "one|", "!");
    typeAt(ana!, "one!|", "!");
    expect(said.splice(0)).toStrictEqual(["undo true"]);
    expect(editor.dispatchCommand(UNDO_COMMAND, undefined)).toBe(true);
    expect(said.splice(0)).toStrictEqual(["redo true"]);
    expect(editor.dispatchCommand(UNDO_COMMAND, undefined)).toBe(true);
    expect(said.splice(0)).toStrictEqual(["undo false"]);
    expect(shown(ana!)).toBe("p: one");
    expect(selected(ana!)).toBe("one|");
    expect(editor.dispatchCommand(REDO_COMMAND, undefined)).toBe(true);
    expect(said).toStrictEqual(["undo true"]);
    expect(shown(ana!)).toBe("p: one!");
  });

  const open = (maxUndoSteps: number) =>
    new Doc(
      createLexicalDocNodeConfig({
        mode: testMode(),
        undoManager: { maxUndoSteps },
      }),
    );

  test("without steps, they are for who comes after", () => {
    const editor = createEditor();
    const unbind = syncLexicalWithDoc(editor, open(0));
    editor.update(() => $paragraphs("one"), { discrete: true });
    expect(editor.dispatchCommand(UNDO_COMMAND, undefined)).toBe(false);
    unbind();
  });

  test.each([
    ["warn of a second history", true, 1],
    ["do not warn without one", false, 0],
  ])("%s", async (_, hasHistory, count) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const editor = createEditor();
    // As `<HistoryPlugin />`, whose effect runs after ours.
    const unbind = syncLexicalWithDoc(editor, open(10));
    if (hasHistory)
      editor.registerCommand(UNDO_COMMAND, () => true, COMMAND_PRIORITY_EDITOR);
    await Promise.resolve();
    expect(warn).toHaveBeenCalledTimes(count);
    unbind();
  });
});

test("the steps stay when the document is bound again", () => {
  const [ana] = createPeers(() => $paragraphs("one"));
  typeAt(ana!, "one|", "!");
  ana!.unbind();
  const editor = createEditor();
  syncLexicalWithDoc(editor, ana!.doc);
  editor.dispatchCommand(UNDO_COMMAND, undefined);
  const text = editor.getEditorState().read(() => $getRoot().getTextContent());
  expect(text).toBe("one");
});

test("an app can keep the steps, and load them in another document", () => {
  const [ana] = createPeers(() => $paragraphs("one"));
  editAt(ana!, "o[n]e", () => undefined);
  typeAt(ana!, "o[n]e", "N");
  const { doc } = ana!;
  const history: unknown = JSON.parse(
    JSON.stringify(doc.undoManager.exportHistory()),
  );
  const [bob] = createPeers(() => $paragraphs("one"), { count: 1 });
  bob!.unbind();
  const config = {
    ...createLexicalDocNodeConfig({
      mode: testMode(),
      undoManager: { maxUndoSteps: 10 },
    }),
    id: doc.root.id,
  };
  const copy = Doc.fromJSON(config, doc.toJSON());
  copy.undoManager.importHistory(history);
  const editor = createEditor();
  syncLexicalWithDoc(editor, copy);
  editor.dispatchCommand(UNDO_COMMAND, undefined);
  expect(selected({ ...bob!, editor, doc: copy })).toBe("o[n]e");
});
