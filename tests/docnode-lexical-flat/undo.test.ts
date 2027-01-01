import {
  SKIP_UNDO_TAG,
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical-flat";
import { Doc } from "@docukit/docnode";
import { $patchStyleText } from "@lexical/selection";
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
  openAgain,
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
const color = (value: string) => (selection: RangeSelection) =>
  $patchStyleText(selection, { color: value });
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
      "gave another color",
      (ana) => editAt(ana, "Intro\n[light]\nEnd", color("red")),
      (bob) => editAt(bob, "Intro\n[light]\nEnd", color("blue")),
      "p: Intro\np: [color: blue;]light[/]\np: End",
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
      "wrote after a new word, whose first letter they deleted",
      (ana) => typeAt(ana, "Intro\n[lig]ht\nEnd", "XYZ"),
      (bob) => {
        editAt(bob, "Intro\n[X]YZht\nEnd", (x) => x.removeText());
        typeAt(bob, "Intro\nYZ|ht\nEnd", "BBB");
      },
      // The undo of `ordered()` leaves what is typed at once if its first letter
      // is gone.
      isCrdt()
        ? "p: Intro\np: ligBBBht\np: End"
        : "p: Intro\np: YZligBBBht\np: End",
    ],
    [
      "joined where two lines had been",
      (ana) =>
        update(ana, () => $getRoot().append($line("Intro"), $line("light"))),
      (bob) => {
        update(bob, () => void $line("End").insertBefore($paragraph("Start")));
        editAt(bob, "Start\n|End\nIntro\nlight", (x) =>
          x.deleteCharacter(true),
        );
      },
      "p: Intro\np: light\np: StartEnd",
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

  test("joined where a line had been", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three", "four"));
    const [ana, bob] = peers;
    update(ana!, () => void $line("one").insertAfter($line("three")));
    syncAll(peers);
    editAt(bob!, "one\nthree\ntwo\n|four", (x) => x.deleteCharacter(true));
    syncAll(peers);
    for (let i = 0; i < 2; i++) {
      undo(ana!);
      syncAll(peers);
      expect(shownByAll(peers)).toBe("p: one\np: twofour\np: three");
      redo(ana!);
      syncAll(peers);
      expect(shownByAll(peers)).toBe("p: one\np: three\np: twofour");
    }
  });

  const TABLE = "table:\n  tablerow:\n    tablecell:\n      p: ";

  // What is done with less than half a second between is one step.
  test("wrote in the new table, which stays with all of its step", () => {
    const peers = createPeers(() => $paragraphs("a"), { mergeInterval: 500 });
    const [ana, bob] = peers;
    typeAt(ana!, "a|", " sentence");
    update(ana!, () => void $line("a sentence").insertAfter($table([["b"]])));
    syncAll(peers);
    typeAt(bob!, "a sentence\nb|", "!");
    syncAll(peers);
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`p: a sentence\n${TABLE}b!`);
    expect(ana!.doc.undoManager.canUndo()).toBe(false);
  });

  // `ordered()` made the nodes of the table again.
  test("wrote in the new table, where the user goes on", () => {
    const peers = createPeers(() => $paragraphs("a"));
    const [ana, bob] = peers;
    update(ana!, () => void $line("a").insertAfter($table([["b"]])));
    syncAll(peers);
    typeAt(bob!, "a\nb|", "!");
    syncAll(peers);
    const other = openAgain(ana!);
    undo(ana!);
    typeAt(ana!, "a\nb!|", "?");
    typeAt(other, "a\nb!?|", ".");
    syncAll(peers);
    expect(shownByAll([...peers, other])).toBe(`p: a\n${TABLE}b!?.`);
  });

  test("wrote in a new table, where a line of before is too", () => {
    const peers = createPeers(() => $paragraphs("a"));
    const [ana, bob] = peers;
    update(ana!, () => {
      $getRoot().append($table([["z"]]));
      $line("z").insertAfter($line("a"));
    });
    syncAll(peers);
    typeAt(bob!, "z|\na", "!");
    syncAll(peers);
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`${TABLE}z!\n      p: a`);
  });

  test("wrote in a table that an undo gave back: a redo leaves it", () => {
    const peers = createPeers(() =>
      $getRoot().append($paragraph("a"), $table([["b"]])),
    );
    const [ana, bob] = peers;
    update(ana!, () => $getRoot().getLastChildOrThrow().remove());
    syncAll(peers);
    undo(ana!);
    syncAll(peers);
    typeAt(bob!, "a\nb|", "!");
    syncAll(peers);
    redo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe(`p: a\n${TABLE}b!`);
    expect(ana!.doc.undoManager.canRedo()).toBe(false);
  });

  test("moved to between two lines that were in it", () => {
    const peers = createPeers(() => {
      $getRoot().append($table([["x"]]));
      $line("x").insertAfter($paragraph("a"));
      $line("a").insertAfter($paragraph("b"));
    });
    const [ana, bob] = peers;
    update(ana!, () => $getRoot().append($line("a"), $line("b")));
    syncAll(peers);
    update(bob!, () => {
      $line("a").insertAfter($getRoot().getFirstChildOrThrow());
    });
    syncAll(peers);
    undo(ana!);
    syncAll(peers);
    // In `ordered()` the table would go in itself: all stays where it is.
    expect(shownByAll(peers)).toBe(
      isCrdt() ? `${TABLE}x\n      p: a\n      p: b` : `p: a\n${TABLE}x\np: b`,
    );
  });

  test("wrote after a word that a step typed over twice", () => {
    const peers = createPeers(() => $paragraphs("one two"), {
      mergeInterval: 500,
    });
    const [ana, bob] = peers;
    typeAt(ana!, "[one] two", "XYZ");
    typeAt(ana!, "[XYZ] two", "ABC");
    syncAll(peers);
    typeAt(bob!, "ABC| two", "!");
    syncAll(peers);
    undo(ana!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one! two");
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

  test("say when somebody else took out all of the last step", () => {
    const peers = createPeers(() => $paragraphs("a"));
    const [ana, bob] = peers;
    const said: boolean[] = [];
    const say = (can: boolean) => {
      said.push(can);
      return false;
    };
    const { editor } = openAgain(ana!);
    for (const own of [ana!.editor, editor])
      own.registerCommand(CAN_UNDO_COMMAND, say, COMMAND_PRIORITY_LOW);
    typeAt(ana!, "a|", "X");
    syncAll(peers);
    editAt(bob!, "a[X]", (selection) => selection.removeText());
    syncAll(peers);
    undo(ana!);
    expect(said).toStrictEqual([true, true, false, false]);
  });

  describe("after an edit that Lexical did not commit yet", () => {
    const $type = (line: string, text: string) =>
      void $line(line).selectEnd().insertText(text);

    test.each<[string, (ana: Peer) => void]>([
      [
        "in another update",
        (ana) => {
          ana.editor.update(() => $type("ab", "c"));
          undo(ana);
        },
      ],
      [
        "in the same one",
        (ana) =>
          ana.editor.update(() => {
            $type("ab", "c");
            undo(ana);
          }),
      ],
    ])("undo takes it back: %s", async (_, run) => {
      const [ana] = createPeers(() => $paragraphs("a"));
      typeAt(ana!, "a|", "b");
      run(ana!);
      await Promise.resolve();
      expect(shown(ana!)).toBe("p: ab");
      redo(ana!);
      expect(shown(ana!)).toBe("p: abc");
    });

    test("there is nothing to redo", async () => {
      const [ana] = createPeers(() => $paragraphs("a"));
      typeAt(ana!, "a|", "b");
      undo(ana!);
      ana!.editor.update(() => $type("a", "c"));
      redo(ana!);
      await Promise.resolve();
      expect(shown(ana!)).toBe("p: ac");
    });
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

test("the first edit has an undo, also right after the document is loaded", () => {
  const [ana] = createPeers(() => $paragraphs("one"));
  const config = createLexicalDocNodeConfig({
    mode: testMode(),
    undoManager: { maxUndoSteps: 10 },
  });
  const { doc: saved } = ana!;
  const doc = Doc.fromJSON({ ...config, id: saved.root.id }, saved.toJSON());
  const editor = createEditor();
  syncLexicalWithDoc(editor, doc);
  const loaded = { ...ana!, editor, doc };
  typeAt(loaded, "one|", "!");
  expect(shown(loaded)).toBe("p: one!");
  undo(loaded);
  expect(shown(loaded)).toBe("p: one");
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
