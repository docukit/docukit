import { $createCodeNode } from "@lexical/code-core";
import { $createAutoLinkNode, $createLinkNode } from "@lexical/link";
import { $createListItemNode, $createListNode } from "@lexical/list";
import { $createMarkNode } from "@lexical/mark";
import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import {
  $create,
  $createLineBreakNode,
  $createParagraphNode,
  $createTabNode,
  $createTextNode,
  $getRoot,
  $getState,
  $setState,
  arraySetValue,
  arrayValue,
  createState,
  DecoratorNode,
  ElementNode,
  nodeSchema,
  numberValue,
  ParagraphNode,
  stringValue,
  TextNode,
  withField,
  type LexicalNode,
  type LexicalUpdateJSON,
  type SerializedElementNode,
} from "lexical";
import { describe, expect, test } from "vitest";
import {
  $line,
  $paragraph,
  $paragraphs,
  createPeers,
  editAt,
  shownByAll,
  syncAll,
  typeAt,
  undo,
  update,
  type Peer,
} from "./utils.js";

const jsonOf = ({ editor }: Peer) => editor.getEditorState().toJSON();

/** What all of them have, as JSON. */
function same(peers: readonly Peer[]) {
  shownByAll(peers);
  for (const peer of peers)
    expect(jsonOf(peer)).toStrictEqual(jsonOf(peers[0]!));
  return JSON.stringify(jsonOf(peers[0]!));
}

/** Every core node, with props that are not their usual values. */
const $coreNodes = () =>
  $getRoot().append(
    $createHeadingNode("h2").append($createTextNode("Title")),
    $createQuoteNode().append($createTextNode("Quote")),
    $createCodeNode("ts").append(
      $createTextNode("a"),
      $createLineBreakNode(),
      $createTabNode(),
      $createTextNode("b"),
    ),
    $createParagraphNode()
      .setFormat("center")
      .setIndent(2)
      .setDirection("rtl")
      .append(
        $createTextNode("Bold")
          .toggleFormat("bold")
          .setStyle("color: red;")
          .setMode("token")
          .setDetail(2),
        $createLineBreakNode(),
        $createTabNode(),
        $createLinkNode("https://a.com", {
          rel: "noopener",
          target: "_blank",
          title: "A",
        }).append($createTextNode("link")),
        $createLinkNode("https://b.com").append($createTextNode("plain")),
        $createAutoLinkNode("https://c.com", { isUnlinked: true }).append(
          $createTextNode("auto"),
        ),
        $createMarkNode(["c1", "c2"]).append($createTextNode("marked")),
      ),
    $createListNode("number", 3).append(
      $createListItemNode().append($createTextNode("three")),
      $createListItemNode().append($createTextNode("four")),
    ),
    $createListNode("check").append(
      $createListItemNode(true).append($createTextNode("done")),
      $createListItemNode(false).append($createTextNode("todo")),
    ),
    $createParagraphNode().setTextFormat(1).setTextStyle("color: blue;"),
    $createHeadingNode("h3").setTextFormat(2),
  );

test("each core node is for the others as Lexical has it", () => {
  const peers = createPeers(() => undefined);
  update(peers[0]!, $coreNodes);
  syncAll(peers);
  expect(same(peers)).toContain('"rel":"noopener"');
});

describe("a block that changes its type is the same line", () => {
  const heading = (peer: Peer, text: string) =>
    update(peer, () => {
      $line(text).replace($createHeadingNode("h1"), true);
    });

  test("somebody else types in it, and an undo gives it back", () => {
    const peers = createPeers(() => $paragraphs("title", "end"));
    heading(peers[0]!, "title");
    typeAt(peers[1]!, "title|\nend", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("heading: title!\np: end");
    undo(peers[0]!);
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: title!\np: end");
  });

  test("two people make it a heading: there is one", () => {
    const peers = createPeers(() => $paragraphs("title"));
    for (const peer of peers) heading(peer, "title");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("heading: title");
  });

  test("an empty one gets what somebody else types in it", () => {
    const peers = createPeers(() => $paragraphs("", "end"));
    heading(peers[0]!, "");
    typeAt(peers[1]!, "|\nend", "title");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("heading: title\np: end");
  });

  test("it keeps the alignment that somebody else gives it", () => {
    const peers = createPeers(() => $paragraphs("title"));
    heading(peers[0]!, "title");
    update(peers[1]!, () => void $line("title").setFormat("center"));
    syncAll(peers);
    expect(same(peers)).toContain('"format":"center"');
    expect(shownByAll(peers)).toBe("heading: title");
  });
});

describe("what is pasted in an empty line is not that line", () => {
  const paste = (peer: Peer) =>
    editAt(peer, "start\n|\nend", (selection) =>
      selection.insertNodes([$paragraph("one"), $paragraph("two")]),
    );

  test("it stays when somebody else deletes the line", () => {
    const peers = createPeers(() => $paragraphs("start", "", "end"));
    paste(peers[0]!);
    update(peers[1]!, () => $line("").remove());
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: start\np: one\np: two\np: end");
  });
});

/** An image: a block without children. */
class ImageNode extends DecoratorNode<undefined> {
  __src = "";
  __width = 0;
  override $config() {
    return this.config("image", {
      extends: DecoratorNode,
      inline: false,
      json: nodeSchema<ImageNode>()({
        src: withField(stringValue(""), { field: "__src" }),
        width: withField(numberValue(0), { field: "__width" }),
      }),
    });
  }
}

/** An icon in a line. */
class IconNode extends DecoratorNode<undefined> {
  __name = "";
  override $config() {
    return this.config("icon", {
      extends: DecoratorNode,
      inline: true,
      json: nodeSchema<IconNode>()({
        name: withField(stringValue(""), { field: "__name" }),
      }),
    });
  }
}

/** Some tags around a part of a line. Their order says something. */
class TagsNode extends ElementNode {
  __tags: readonly string[] = [];
  override $config() {
    const tags = withField(arrayValue(stringValue("")), { field: "__tags" });
    return this.config("tags", {
      extends: ElementNode,
      inline: true,
      json: nodeSchema<TagsNode>()({ tags }),
    });
  }
}

test("a list of values of an inline element is one value", () => {
  const nodes = [TagsNode];
  const peers = createPeers(
    () => {
      const tags = Object.assign($create(TagsNode), {
        __tags: ["z", "a", "z"],
      });
      $paragraphs("a ");
      $line("a ").append(tags.append($createTextNode("word")));
    },
    { nodes },
  );
  typeAt(peers[0]!, "a wo|rd", "!");
  syncAll(peers);
  expect(shownByAll(peers)).toBe("p: a [tags]wo!rd[/]");
  expect(same(peers)).toContain('"tags":["z","a","z"]');
});

/** A mention: a text that is one thing. */
class MentionNode extends TextNode {
  override $config() {
    return this.config("mention", { extends: TextNode });
  }
  override isTextEntity(): true {
    return true;
  }
  override canInsertTextBefore() {
    return false;
  }
  override canInsertTextAfter() {
    return false;
  }
}

const $icon = (name: string) =>
  Object.assign($create(IconNode), { __name: name });
const $mention = (text: string) => $create(MentionNode).setTextContent(text);

describe("nodes without children", () => {
  const nodes = [ImageNode, IconNode, MentionNode];

  test("a block: two people change two of its props, and one moves it", () => {
    const peers = createPeers(
      () => $getRoot().append($create(ImageNode), $paragraph("end")),
      { nodes },
    );
    const $image = () => {
      const image = $getRoot()
        .getChildren()
        .find((node) => node instanceof ImageNode);
      if (!image) throw new Error("No image");
      return image.getWritable();
    };
    update(peers[0]!, () => void ($image().__width = 10));
    update(peers[0]!, () => void $getRoot().append($image()));
    update(peers[1]!, () => void ($image().__src = "a.png"));
    syncAll(peers);
    expect(same(peers)).toContain('"src":"a.png","width":10');
    expect(shownByAll(peers)).toBe("p: end\n(image)");
  });

  test("a block: one deletes it, and the other types around it", () => {
    const peers = createPeers(
      () =>
        $getRoot().append(
          $paragraph("one"),
          $create(ImageNode),
          $paragraph("two"),
        ),
      { nodes },
    );
    update(peers[0]!, () => $getRoot().getChildAtIndex(1)?.remove());
    typeAt(peers[1]!, "one|\ntwo", "!");
    typeAt(peers[1]!, "one!\n|two", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: one!\np: !two");
  });

  test("a block goes in the place of a line, and the other types in it", () => {
    const peers = createPeers(() => $paragraphs("one", "two"), { nodes });
    update(peers[0]!, () => void $line("one").replace($create(ImageNode)));
    typeAt(peers[1]!, "one|\ntwo", "!");
    syncAll(peers);
    expect(shownByAll(peers)).toMatch(/^\(image\)\n(p: !\n)?p: two$/);
  });

  test("in a line: they are letters of it", () => {
    const peers = createPeers(
      () => {
        $paragraphs("ab");
        $line("ab").append($icon("x"), $icon("x"), $icon("y"));
      },
      { nodes },
    );
    typeAt(peers[0]!, "a|b", "-");
    update(peers[1]!, () => {
      $line("ab").getLastChild()?.insertBefore($icon("z"));
    });
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a-b(icon)(icon)(icon)(icon)");
    const names = [...same(peers).matchAll(/"name":"(.)"/g)].map((x) => x[1]);
    expect(names).toStrictEqual(["x", "x", "z", "y"]);
  });

  test("a mention: two side by side are two, and what is typed next to one is not in it", () => {
    const peers = createPeers(
      () => {
        $paragraphs("a");
        $line("a").append($mention("@ana"), $mention("@ana"));
      },
      { nodes },
    );
    expect(shownByAll(peers)).toBe("p: a[mention]@ana[/][mention]@ana[/]");
    typeAt(peers[0]!, "a|@ana@ana", "-");
    update(peers[1]!, () => {
      $line("a@ana@ana").append($createTextNode("!"));
    });
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: a-[mention]@ana[/][mention]@ana[/]!");
  });

  test("a text becomes a mention, and a text again", () => {
    const peers = createPeers(() => $paragraphs("@ana"), { nodes });
    const $text = () => $line("@ana").getAllTextNodes()[0]!;
    update(peers[0]!, () => void $text().replace($mention("@ana")));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: [mention]@ana[/]");
    update(peers[1]!, () => void $text().replace($createTextNode("@ana")));
    syncAll(peers);
    expect(shownByAll(peers)).toBe("p: @ana");
  });
});

const colorState = createState("color", {
  parse: (value) => (typeof value === "string" ? value : ""),
});
const sizeState = createState("size", {
  parse: (value) => (typeof value === "number" ? value : 0),
});
const tagsState = createState("tags", { parse: arraySetValue(stringValue()) });

/** A paragraph with a NodeState key of its own at the top level of its JSON. */
class LevelNode extends ParagraphNode {
  override $config() {
    return this.config("level", {
      extends: ParagraphNode,
      stateConfigs: [{ stateConfig: sizeState, flat: true }],
    });
  }
}

describe("NodeState", () => {
  test("two people change two keys of a line, and one goes back", () => {
    const peers = createPeers(() => $paragraphs("a"));
    update(peers[0]!, () => void $setState($line("a"), colorState, "red"));
    update(peers[1]!, () => void $setState($line("a"), sizeState, 2));
    syncAll(peers);
    expect(same(peers)).toMatch(
      /"color":"red".*"size":2|"size":2.*"color":"red"/,
    );
    update(peers[1]!, () => void $setState($line("a"), colorState, ""));
    syncAll(peers);
    expect(same(peers)).toContain('"$":{"size":2}');
  });

  test("two people add a member to a set", () => {
    const peers = createPeers(() => $paragraphs("a"));
    const add = (peer: Peer, tag: string) =>
      update(peer, () => {
        $setState($line("a"), tagsState, (tags) => [...tags, tag]);
      });
    add(peers[0]!, "x");
    add(peers[1]!, "y");
    syncAll(peers);
    shownByAll(peers);
    const read = ({ editor }: Peer) =>
      editor.getEditorState().read(() => $getState($line("a"), tagsState));
    for (const peer of peers)
      expect(read(peer).toSorted()).toStrictEqual(["x", "y"]);
  });

  test("of a text, a key at the top level, and of the root", () => {
    const peers = createPeers(
      () =>
        $getRoot().append(
          $create(LevelNode).append($createTextNode("a")),
          $paragraph("b"),
        ),
      { nodes: [LevelNode] },
    );
    update(peers[0]!, () => {
      $setState($line("a"), sizeState, 3);
      $setState($line("b").getAllTextNodes()[0]!, colorState, "blue");
    });
    update(peers[1]!, () => {
      $setState($getRoot(), colorState, "red");
      $getRoot().setDirection("rtl");
    });
    syncAll(peers);
    const json = same(peers);
    for (const own of ['"size":3', '"color":"blue"', '"color":"red"', '"rtl"'])
      expect(json).toContain(own);
    update(peers[0]!, () => {
      $setState($getRoot(), colorState, "");
      $setState($line("a"), sizeState, 0);
    });
    syncAll(peers);
    expect(same(peers)).not.toMatch(/"red"|"size":3/);
  });
});

type SerializedData = SerializedElementNode & { data: unknown };

/** An element that writes any JSON value that it has, with code of its own. */
class DataNode extends ElementNode {
  __data: unknown = "";
  static override getType() {
    return "data";
  }
  static override clone(node: DataNode) {
    return new DataNode(node.__key);
  }
  override afterCloneFrom(node: this) {
    super.afterCloneFrom(node);
    this.__data = node.__data;
  }
  static override importJSON(json: SerializedData) {
    return new DataNode().updateFromJSON(json);
  }
  override updateFromJSON(json: LexicalUpdateJSON<SerializedData>) {
    const self = super.updateFromJSON(json).getWritable();
    self.__data = json.data;
    return self;
  }
  override exportJSON(): SerializedData {
    return { ...super.exportJSON(), data: this.getLatest().__data };
  }
}

test("a prop has any value that JSON has", () => {
  const values: unknown[] = [
    null,
    [],
    [[1]],
    [[1], [2]],
    ["a"],
    { t: 1, n: null },
    "x",
    false,
    0,
    JSON.parse('{"__proto__": {"a": 1}}'),
  ];
  const peers = createPeers(() => undefined, { nodes: [DataNode] });
  update(peers[0]!, () =>
    $getRoot().append(
      ...values.map((__data) => Object.assign(new DataNode(), { __data })),
    ),
  );
  syncAll(peers);
  shownByAll(peers);
  const $data = (node: LexicalNode) =>
    node instanceof DataNode ? node.__data : undefined;
  expect(
    peers[1]!.editor
      .getEditorState()
      .read(() => $getRoot().getChildren().map($data)),
  ).toStrictEqual(values);
});

test("a Date is what JSON has of it", () => {
  const peers = createPeers(() => undefined, { nodes: [DataNode] });
  const $edit = () =>
    $getRoot().append(Object.assign(new DataNode(), { __data: new Date(0) }));
  peers[0]!.editor.update(() => void $edit(), { discrete: true });
  syncAll(peers);
  expect(JSON.stringify(jsonOf(peers[1]!))).toContain(
    '"data":"1970-01-01T00:00:00.000Z"',
  );
});
