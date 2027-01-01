import { Doc } from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
} from "@docukit/docnode-lexical-flat";
import { $toggleLink } from "@lexical/link";
import { $insertList } from "@lexical/list";
import { $createHeadingNode } from "@lexical/rich-text";
import {
  $create,
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isTextNode,
  $setCompositionKey,
  COLLABORATION_TAG,
  createEditor,
  DecoratorNode,
  ElementNode,
  nodeSchema,
  stringValue,
  TextNode,
  UNDO_COMMAND,
  withField,
  type RangeSelection,
} from "lexical";
import { describe, expect, test, vi } from "vitest";
import { testMode } from "../utils/mode.js";
import {
  $line,
  $list,
  $paragraph,
  $paragraphs,
  $select,
  createPeer,
  createPeers,
  editAt,
  openAgain,
  selected,
  shown,
  shownByAll,
  syncAll,
  typeAt,
  typeKeys,
  update,
  type Peer,
} from "./utils.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

describe("an update that is not discrete", () => {
  test("is written once Lexical commits it", async () => {
    const peers = createPeers(() => $paragraphs("one"));
    const [ana] = peers;
    ana!.editor.update(() => void $getRoot().append($paragraph("two")));
    ana!.editor.update(() => void $getRoot().append($paragraph("three")));
    await tick();
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np: two\np: three");
  });

  test("a change of another person that comes before the commit waits for it", async () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    ana!.editor.update(() => {
      $line("one").getAllTextNodes()[0]?.setTextContent("one!");
    });
    typeAt(bob!, "one\ntwo|", "?");
    syncAll([bob!, ana!]);
    await tick();
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one!\np: two?");
  });

  test("a change of the document inside of an update is shown after it", async () => {
    const peers = createPeers(() => $paragraphs("one"));
    const [ana, bob] = peers;
    typeAt(bob!, "one|", "!");
    ana!.editor.update(
      () => {
        for (const batch of bob!.sent) ana!.doc.applyOperations(batch);
        ana!.doc.forceCommit();
      },
      { discrete: true },
    );
    await tick();
    expect(shown(ana!)).toBe("p: one!");
  });
});

test("two editors of one document show the same", async () => {
  const [ana] = createPeers(() => $paragraphs("one"));
  const editor = createEditor();
  const unbind = syncLexicalWithDoc(editor, ana!.doc);
  const textOf = () =>
    editor.getEditorState().read(() => $getRoot().getTextContent());
  typeAt(ana!, "one|", "!");
  await tick();
  expect(textOf()).toBe("one!");
  editor.update(() => void $getRoot().append($paragraph("two")), {
    discrete: true,
  });
  await tick();
  expect(shown(ana!)).toBe("p: one!\np: two");
  unbind();
  typeAt(ana!, "one!|\ntwo", "!");
  expect(textOf()).toBe("one!\n\ntwo");
});

test("two editors of one document: a format ends where another one types", () => {
  const [ana] = createPeers(() => $paragraphs("one", "two"));
  const bob = openAgain(ana!);
  editAt(ana!, "one|\ntwo", (selection) => selection.formatText("bold"));
  typeKeys(ana!, "!");
  typeAt(bob, "one!\ntwo|", "?");
  expect(shownByAll([ana!, bob])).toBe("p: one[bold]![/]\np: two?");
  // The last letter that `ana` typed is not the last one of the document.
  editAt(ana!, "one[!]\ntwo?", (selection) => selection.formatText("italic"));
  expect(shownByAll([ana!, bob])).toBe("p: one[bold italic]![/]\np: two?");
});

describe("two editors of one document, and one has an edit that it did not commit", () => {
  function createEditors($build: () => void) {
    const [ana] = createPeers($build);
    return { ana: ana!, bob: openAgain(ana!) };
  }

  type Edit = (selection: RangeSelection) => void;
  test.each<[string, string, Edit, string, string]>([
    [
      "joins the line",
      "one\n|two\nend",
      (selection) => selection.deleteCharacter(true),
      "one\ntwo|\nend",
      "p: onetwo!\np: end",
    ],
    [
      "splits the line before that place",
      "one\nt|wo\nend",
      (selection) => selection.insertParagraph(),
      "one\ntwo|\nend",
      "p: one\np: t\np: wo!\np: end",
    ],
    [
      "makes a link of the line",
      "one\n[two]\nend",
      () => $toggleLink("https://docukit.dev"),
      "one\ntwo|\nend",
      "p: one\np: [link]two[/]!\np: end",
    ],
    [
      "makes the line bold",
      "one\n[two]\nend",
      (selection) => selection.formatText("bold"),
      "one\nt|wo\nend",
      "p: one\np: [bold]t!wo[/]\np: end",
    ],
    [
      "makes the end of the line bold",
      "one\nt[wo]\nend",
      (selection) => selection.formatText("bold"),
      "one\nt[w]o\nend",
      "p: one\np: t![bold]o[/]\np: end",
    ],
    [
      "deletes the line before",
      "[one\n]two\nend",
      (selection) => selection.removeText(),
      "one\ntwo|\nend",
      "p: two!\np: end",
    ],
  ])("the other one %s", async (_, atBob, $edit, atAna, expected) => {
    const { ana, bob } = createEditors(() => $paragraphs("one", "two", "end"));
    ana.editor.update(() => void $select(atAna).insertText("!"));
    editAt(bob, atBob, $edit);
    await tick();
    expect(shown(ana)).toBe(expected);
    expect(shown(bob)).toBe(expected);
  });

  test("a new line after one that the other one joins", async () => {
    const { ana, bob } = createEditors(() => $paragraphs("one", "two", "end"));
    ana.editor.update(() => void $line("two").insertAfter($paragraph("new")));
    editAt(bob, "one\n|two\nend", (selection) =>
      selection.deleteCharacter(true),
    );
    await tick();
    expect(shown(ana)).toBe("p: onetwo\np: new\np: end");
    expect(shown(bob)).toBe("p: onetwo\np: new\np: end");
  });

  test("a line that moves, and that the other one joins", async () => {
    const { ana, bob } = createEditors(() => $paragraphs("one", "two", "end"));
    ana.editor.update(() => void $line("end").insertAfter($line("two")));
    editAt(bob, "one\n|two\nend", (selection) =>
      selection.deleteCharacter(true),
    );
    await tick();
    // The user wants it to be a line there.
    expect(shown(ana)).toBe("p: one\np: end\np: two");
    expect(shown(bob)).toBe("p: one\np: end\np: two");
  });
});

describe("an app edits when it is shown what another person did", () => {
  /** Each text of `answers` that comes from others gets what it says. */
  function answer({ editor }: Peer, answers: Readonly<Record<string, string>>) {
    editor.registerUpdateListener(({ tags, editorState }) => {
      if (!tags.has(COLLABORATION_TAG)) return;
      const text = editorState.read(() => $getRoot().getTextContent());
      const own = answers[text];
      if (own === undefined) return;
      const $edit = () => void $getRoot().append($paragraph(own));
      editor.update($edit, { discrete: true });
    });
  }

  test("it is written once the document can change", async () => {
    const peers = createPeers(() => $paragraphs("one"));
    const [ana, bob] = peers;
    answer(ana!, { "one!": "two", "one!\n\ntwo\n\nthree": "four" });
    typeAt(bob!, "one|", "!");
    syncAll(peers);
    await tick();
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one!\np: two");
    update(bob!, () => void $getRoot().append($paragraph("three")));
    syncAll(peers);
    await tick();
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one!\np: two\np: three\np: four");
  });

  test("what comes until then is shown after it", async () => {
    const peers = createPeers(() => $paragraphs("one"));
    const [ana, bob] = peers;
    answer(ana!, { "one!": "two" });
    typeAt(bob!, "one|", "!");
    typeAt(bob!, "one!|", "?");
    // Each change of `bob` is an event of the document of `ana`.
    for (const batch of bob!.sent.splice(0)) {
      ana!.doc.applyOperations(batch);
      ana!.doc.forceCommit();
    }
    await tick();
    expect(shown(ana!)).toBe("p: one!?\np: two");
  });

  test("it is written too if the editor is unbound before", () => {
    const peers = createPeers(() => $paragraphs("one"));
    const [ana, bob] = peers;
    answer(ana!, { "one!": "two" });
    typeAt(bob!, "one|", "!");
    syncAll(peers);
    ana!.unbind();
    expect(JSON.stringify(ana!.doc.toJSON())).toContain("two");
  });
});

describe("a state that is set whole", () => {
  test("only what is not the same is a change", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "three"));
    const [ana, bob] = peers;
    const { editor } = ana!;
    const json = editor.getEditorState().toJSON();
    const [first] = json.root.children;
    if (first) json.root.children = [first, ...json.root.children.slice(2)];
    editor.setEditorState(editor.parseEditorState(JSON.stringify(json)));
    typeAt(bob!, "one\ntwo\nthree|", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np: three!");
  });

  test("an empty one", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    update(peers[0]!, () => {
      const [first, second] = $getRoot().getChildren();
      first?.remove();
      if ($isElementNode(second)) second.clear();
    });
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p:");
  });
});

test("the transforms of an app are for the edits of its user", async () => {
  const peers = createPeers(() => $paragraphs("one"));
  // Only the editor of `ana` has it. Lexical runs it with what is there.
  peers[0]!.editor.registerNodeTransform(TextNode, (node) => {
    const text = node.getTextContent();
    if (text !== text.toUpperCase()) node.setTextContent(text.toUpperCase());
  });
  await tick();
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: ONE");
  // Else each editor could answer to the changes of the other one for ever.
  typeAt(peers[1]!, "ONE|", " two");
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: ONE two");
  typeAt(peers[0]!, "ONE two|", " three");
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: ONE TWO THREE");
});

describe("while the user composes a letter", () => {
  /** Starts and ends a composition, as the events of the browser do. */
  const compose = ({ editor }: Peer, isOn: boolean) =>
    editor.update(
      () => {
        const node = isOn ? $line("two").getFirstChild() : null;
        $setCompositionKey(node?.getKey() ?? null);
      },
      { discrete: true },
    );
  /** The browser writes the letter in the text node that it knows. */
  const composeAtEnd = (peer: Peer, letter: string) =>
    update(peer, () => {
      const node = $getNodeByKey(peer.editor._compositionKey ?? "");
      if (!$isTextNode(node)) throw new Error("No composition");
      node.setTextContent(node.getTextContent() + letter).select();
    });

  test("what others do in that line waits, and the rest is shown", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    editAt(ana!, "one\ntwo|", () => undefined);
    compose(ana!, true);
    typeAt(bob!, "|one\ntwo", "1");
    typeAt(bob!, "1one\n|two", "2");
    syncAll(peers);
    expect(selected(ana!)).toBe("1one\ntwo|");
    composeAtEnd(ana!, "に");
    expect(selected(ana!)).toBe("1one\ntwoに|");
    compose(ana!, false);
    typeKeys(ana!, "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: 1one\np: 2twoに!");
    expect(selected(ana!)).toBe("1one\n2twoに!|");
  });

  test("a composition that starts in the update that puts the caret there", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    update(ana!, () => {
      const [text] = $line("two").getAllTextNodes();
      text?.select(1, 1);
      $setCompositionKey(text?.getKey() ?? null);
      text?.spliceText(1, 0, "に");
    });
    typeAt(bob!, "|one\ntwo", "1");
    syncAll(peers);
    update(ana!, () => {
      const node = $getNodeByKey(ana!.editor._compositionKey ?? "");
      if ($isTextNode(node)) node.setTextContent("t日本語wo");
      $setCompositionKey(null);
    });
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: 1one\np: t日本語wo");
  });

  test("another person splits that line, and makes it bold: not what is typed", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    editAt(ana!, "one\ntwo|", () => undefined);
    compose(ana!, true);
    editAt(bob!, "one\n[two]", (selection) => selection.formatText("bold"));
    editAt(bob!, "one\nt|wo", (selection) => selection.insertParagraph());
    syncAll(peers);
    composeAtEnd(ana!, "に");
    compose(ana!, false);
    typeKeys(ana!, "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np: [bold]t[/]\np: [bold]wo[/]に!");
  });

  test("another person makes it bold: it is what was not typed since", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    editAt(ana!, "one\ntwo|", () => undefined);
    compose(ana!, true);
    composeAtEnd(ana!, "に");
    editAt(bob!, "one\n[two]", (selection) => selection.formatText("bold"));
    syncAll(peers);
    composeAtEnd(ana!, "ほ");
    composeAtEnd(ana!, "ん");
    compose(ana!, false);
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one\np: [bold]two[/]にほん");
  });

  test.for([
    {
      what: "splits it before the letter",
      edit: (bob: Peer) =>
        editAt(bob, "one\nt|wo\nend", (x) => x.insertParagraph()),
      becomes: "p: one\np: t\np: woにほ!\np: end",
    },
    {
      what: "joins it to the one before",
      edit: (bob: Peer) =>
        editAt(bob, "one\n|two\nend", (x) => x.deleteCharacter(true)),
      becomes: "p: onetwoにほ!\np: end",
    },
    {
      what: "makes it a list item",
      edit: (bob: Peer) =>
        editAt(bob, "one\n|two\nend", () => $insertList("bullet")),
      becomes: "p: one\nbullet:\n  1. twoにほ!\np: end",
    },
  ])("another person $what: its nodes stay", ({ edit, becomes }) => {
    const peers = createPeers(() => $paragraphs("one", "two", "end"));
    const [ana, bob] = peers;
    editAt(ana!, "one\ntwo|\nend", () => undefined);
    compose(ana!, true);
    composeAtEnd(ana!, "に");
    edit(bob!);
    typeAt(bob!, "|one", "1");
    syncAll(peers);
    // The rest of the document waits only if it is next to that line.
    expect(selected(ana!)).toContain("\ntwoに|\nend");
    composeAtEnd(ana!, "ほ");
    expect(selected(ana!)).toContain("\ntwoにほ|\nend");
    compose(ana!, false);
    typeKeys(ana!, "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe(becomes.replace("one", "1one"));
    expect(selected(ana!)).toContain("にほ!|");
  });

  test("another person joins that line", () => {
    const peers = createPeers(() => $paragraphs("one", "two", "end"));
    const [ana, bob] = peers;
    editAt(ana!, "one\ntwo|\nend", () => undefined);
    compose(ana!, true);
    editAt(bob!, "one\n|two\nend", (x) => x.deleteCharacter(true));
    syncAll(peers);
    composeAtEnd(ana!, "に");
    compose(ana!, false);
    typeKeys(ana!, "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: onetwoに!\np: end");
  });

  test("another person deletes that line", () => {
    const peers = createPeers(() => $paragraphs("one", "two"));
    const [ana, bob] = peers;
    editAt(ana!, "one\ntwo|", () => undefined);
    compose(ana!, true);
    update(bob!, () => $line("two").remove());
    syncAll(peers);
    composeAtEnd(ana!, "に");
    compose(ana!, false);
    typeKeys(ana!, "!");
    syncAll(peers);
    expect(shownByAll(peers)).toContain("p: one");
  });
});

// Some nodes that only the newer version of the app has.

class CalloutNode extends ElementNode {
  override $config() {
    return this.config("callout", { extends: ElementNode });
  }
}

class SpoilerNode extends ElementNode {
  override $config() {
    return this.config("spoiler", { extends: ElementNode, inline: true });
  }
}

class TagNode extends TextNode {
  override $config() {
    return this.config("tag", { extends: TextNode });
  }
}

class StampNode extends DecoratorNode<undefined> {
  override $config() {
    return this.config("stamp", { extends: DecoratorNode });
  }
}

const $callout = () =>
  $getRoot().append(
    new CalloutNode().append($createTextNode("Bring water")),
    $paragraph("Meet at noon"),
  );

describe("an app that does not have the class of a node", () => {
  /** Writes in the editor as an app can: also in one that is read-only. */
  const write = ({ editor }: Peer) =>
    editor.update(() => void $getRoot().append($createParagraphNode()), {
      discrete: true,
    });

  test("is read-only, and the document stays as it is", () => {
    const [author] = createPeers($callout, { count: 1, nodes: [CalloutNode] });
    const json = author!.doc.toJSON();
    const onError = vi.fn();
    const old = createPeer(json, { onError });
    expect(onError).toHaveBeenCalledOnce();
    expect(old.editor.isEditable()).toBe(false);
    write(old);
    expect(old.sent).toStrictEqual([]);
    expect(old.doc.toJSON()).toStrictEqual(json);
    old.unbind();
    expect(old.editor.isEditable()).toBe(true);
  });

  test("shows the rest, and what other people do", () => {
    const $build = () => {
      $callout();
      $line("Meet at noon").append(
        new SpoilerNode().append($createTextNode(" with cake")),
        new StampNode(),
        new TagNode(" #party"),
      );
    };
    const nodes = [CalloutNode, SpoilerNode, StampNode, TagNode];
    const [author] = createPeers($build, { count: 1, nodes });
    const onError = vi.fn();
    const old = createPeer(author!.doc.toJSON(), { onError });
    const text = () =>
      old.editor.read(() => $getRoot().getTextContent().split("\n\n"));
    expect(text()).toStrictEqual(["Meet at noon with cake #party"]);
    update(author!, () => {
      $line("Meet at noon with cake #party").insertBefore($paragraph("Hi!"));
      $getRoot().append(new CalloutNode());
    });
    syncAll([author!, old]);
    expect(text()).toStrictEqual(["Hi!", "Meet at noon with cake #party"]);
    expect(onError).toHaveBeenCalledOnce();
  });

  test("is read-only once it gets one while its editor changes", async () => {
    const nodes = [CalloutNode];
    const [author] = createPeers(() => $paragraphs("one"), { count: 1, nodes });
    const old = createPeer(author!.doc.toJSON(), { onError: () => undefined });
    update(author!, $callout);
    old.editor.update(() => void syncAll([author!, old]), { discrete: true });
    await tick();
    expect(old.editor.isEditable()).toBe(false);
    write(old);
    expect(old.sent).toStrictEqual([]);
  });

  test("is read-only once it gets one", () => {
    const [author] = createPeers(() => undefined, {
      count: 1,
      nodes: [CalloutNode],
    });
    const onError = vi.fn();
    const old = createPeer(author!.doc.toJSON(), { onError });
    expect(old.editor.isEditable()).toBe(true);
    write(old);
    syncAll([author!, old]);
    // Nothing that the editor shows changes.
    update(author!, () => void $getRoot().append(new CalloutNode()));
    syncAll([author!, old]);
    expect(onError).toHaveBeenCalledOnce();
    expect(old.editor.isEditable()).toBe(false);
    write(old);
    expect(old.editor.dispatchCommand(UNDO_COMMAND, undefined)).toBe(false);
    expect(old.sent).toStrictEqual([]);
    expect(old.doc.toJSON()).toStrictEqual(author!.doc.toJSON());
  });

  test("an `onError` that throws leaves the editor as it was", () => {
    const [author] = createPeers($callout, { count: 1, nodes: [CalloutNode] });
    const editor = createEditor({
      onError: (error) => {
        throw error;
      },
    });
    expect(() => syncLexicalWithDoc(editor, author!.doc)).toThrow("callout");
    expect(editor.isEditable()).toBe(true);
    const doc = new Doc(createLexicalDocNodeConfig({ mode: testMode() }));
    const unbind = syncLexicalWithDoc(editor, doc);
    editor.update(() => $paragraphs("one"), { discrete: true });
    expect(JSON.stringify(doc.toJSON())).toContain("one");
    unbind();
  });
});

// A box has a `width`, and a `color` in the newer version of the app.

class BoxNode extends ElementNode {
  __width = "";
  override $config() {
    const width = withField(stringValue(""), { field: "__width" });
    return this.config("box", {
      extends: ElementNode,
      children: "inline",
      json: nodeSchema<BoxNode>()({ width }),
    });
  }
}

class NewBoxNode extends ElementNode {
  __width = "";
  __color = "";
  override $config() {
    const width = withField(stringValue(""), { field: "__width" });
    const color = withField(stringValue(""), { field: "__color" });
    return this.config("box", {
      extends: ElementNode,
      children: "inline",
      json: nodeSchema<NewBoxNode>()({ width, color }),
    });
  }
}

/** The same in a text. */
class WordNode extends TextNode {
  override $config() {
    return this.config("word", { extends: TextNode });
  }
}

class NewWordNode extends TextNode {
  __color = "";
  override $config() {
    const color = withField(stringValue(""), { field: "__color" });
    return this.config("word", {
      extends: TextNode,
      json: nodeSchema<NewWordNode>()({ color }),
    });
  }
}

/** The same in a line. */
class ChipNode extends BoxNode {
  override $config() {
    return this.config("chip", { extends: BoxNode, inline: true });
  }
}

class NewChipNode extends NewBoxNode {
  override $config() {
    return this.config("chip", { extends: NewBoxNode, inline: true });
  }
}

describe("a prop that an older version of the app does not know", () => {
  /** A person with each version of the app, in a document with a box. */
  function createVersions() {
    const [newer] = createPeers(
      () => {
        const box = Object.assign(new NewBoxNode(), {
          __width: "S",
          __color: "red",
        });
        $getRoot().append(box.append($createTextNode("in")));
      },
      { count: 1, nodes: [NewBoxNode] },
    );
    const older = createPeer(newer!.doc.toJSON(), { nodes: [BoxNode] });
    return { newer: newer!, older };
  }

  const set = (peer: Peer, fields: { __width?: string; __color?: string }) =>
    update(peer, () => {
      Object.assign($getRoot().getFirstChildOrThrow().getWritable(), fields);
    });
  const jsonOf = ({ editor }: Peer) => JSON.stringify(editor.getEditorState());

  test("stays when somebody edits the node there", () => {
    const { newer, older } = createVersions();
    set(older, { __width: "L" });
    typeAt(older, "in|", "side");
    syncAll([newer, older]);
    expect(jsonOf(newer)).toContain('"width":"L","color":"red"');
    set(older, { __width: "" });
    syncAll([newer, older]);
    expect(jsonOf(newer)).toContain('"width":"","color":"red"');
    set(newer, { __color: "" });
    syncAll([newer, older]);
    expect(jsonOf(newer)).toContain('"width":"","color":""');
  });

  test("of an inline element stays when somebody edits it there", () => {
    const $build = () => {
      const chip = Object.assign(new NewChipNode(), {
        __width: "S",
        __color: "red",
      });
      $paragraphs("a ");
      $line("a ").append(chip.append($createTextNode("word")));
    };
    const nodes = [NewChipNode];
    const [newer] = createPeers($build, { count: 1, nodes });
    const older = createPeer(newer!.doc.toJSON(), { nodes: [ChipNode] });
    editAt(older, "a [word]", (selection) => selection.formatText("bold"));
    typeAt(older, "a wo|rd", "--");
    syncAll([newer!, older]);
    expect(shown(newer!)).toBe("p: a [chip][bold]wo--rd[/][/]");
    expect(jsonOf(newer!)).toContain('"width":"S","color":"red"');
    update(older, () => {
      const chip = $line("a wo--rd").getLastChildOrThrow();
      Object.assign(chip.getWritable(), { __width: "L" });
    });
    syncAll([newer!, older]);
    expect(jsonOf(newer!)).toContain('"width":"L","color":"red"');
    // What is typed at its ends is in it too.
    typeAt(older, "a wo--rd|", ">");
    update(older, () => {
      const text = $line("a wo--rd>").getAllTextNodes().at(-1);
      text!.select(0, 0).insertText("<");
    });
    syncAll([newer!, older]);
    expect(shown(newer!)).toBe("p: a [chip][bold]<wo--rd>[/][/]");
    expect(shown(older)).toBe(shown(newer!));
    // Another one next to it is not the same.
    update(older, () => {
      const chip = Object.assign(new ChipNode(), { __width: "L" });
      $line("a <wo--rd>").append(chip.append($createTextNode("new")));
    });
    syncAll([newer!, older]);
    expect(shown(newer!)).toBe("p: a [chip][bold]<wo--rd>[/][/][chip]new[/]");
    expect(shown(older)).toBe(shown(newer!));
  });

  test("of a text is the one of what somebody types at its ends", () => {
    const $build = () => {
      const tag = $create(NewWordNode).setTextContent("word");
      $paragraphs("a ");
      $line("a ").append(Object.assign(tag, { __color: "red" }));
    };
    const [newer] = createPeers($build, { count: 1, nodes: [NewWordNode] });
    const older = createPeer(newer!.doc.toJSON(), { nodes: [WordNode] });
    typeAt(older, "a word|", ">");
    update(older, () => {
      const text = $line("a word>").getAllTextNodes().at(-1);
      text!.select(0, 0).insertText("<");
    });
    syncAll([newer!, older]);
    expect(shown(newer!)).toBe("p: a [word]<word>[/]");
    expect(shown(older)).toBe("p: a [word]<word>[/]");
    expect(jsonOf(newer!)).toContain('"color":"red"');
  });

  test("goes when somebody changes the type of the node there", () => {
    const { newer, older } = createVersions();
    update(older, () => {
      $getRoot().getFirstChildOrThrow().replace($createHeadingNode("h1"), true);
    });
    syncAll([newer, older]);
    expect(shown(newer)).toBe("heading: in");
    update(newer, () => {
      $getRoot().getFirstChildOrThrow().replace(new NewBoxNode(), true);
    });
    expect(jsonOf(newer)).toContain('"width":"","color":""');
  });
});

describe("the configuration", () => {
  test("a document of another one fails before the editor changes", () => {
    const editor = createEditor();
    editor.update(() => $paragraphs("draft"), { discrete: true });
    const before = editor.getEditorState();
    const doc = new Doc({ type: "note", mode: testMode(), extensions: [] });
    expect(() => syncLexicalWithDoc(editor, doc)).toThrow(
      /createLexicalDocNodeConfig/,
    );
    expect(editor.getEditorState()).toBe(before);
  });

  test("the type of the document goes in the factory", () => {
    const type = "note";
    const config = createLexicalDocNodeConfig({ type, mode: testMode() });
    const unbind = syncLexicalWithDoc(createEditor(), new Doc(config));
    unbind();
    const other = { ...createLexicalDocNodeConfig({ mode: testMode() }), type };
    expect(() => syncLexicalWithDoc(createEditor(), new Doc(other))).toThrow(
      /createLexicalDocNodeConfig/,
    );
  });
});

test("the document is loaded while its editor is bound", () => {
  const [ana] = createPeers(() =>
    $getRoot().append($paragraph("one"), $list("bullet", "a", "  b")),
  );
  const editor = createEditor({
    nodes: [...ana!.editor._nodes.values()].map((x) => x.klass),
  });
  syncLexicalWithDoc(editor, ana!.doc)();
  // Unbound, it is a copy.
  editor.update(() => void $getRoot().clear(), { discrete: true });
  expect(shown(ana!)).toContain("a");
});
