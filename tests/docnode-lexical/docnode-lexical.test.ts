import { test, expect, describe } from "vitest";
import { Doc } from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  syncLexicalWithDoc,
  LexicalDocNode,
} from "@docukit/docnode-lexical";
import { assertJson } from "../docnode/utils.js";
import { createLexicalDoc, setLexicalJson } from "./utils.js";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
  type SerializedParagraphNode,
  type SerializedTextNode,
} from "lexical";
import { testMode } from "../utils/mode.js";

describe("docnode to lexical", () => {
  test("an incomplete config fails before the binding touches the editor", () => {
    const editor = createEditor();
    editor.update(
      () => {
        $getRoot().append(
          $createParagraphNode().append($createTextNode("Draft")),
        );
      },
      { discrete: true },
    );
    const before = editor.getEditorState();
    const manual = new Doc({
      type: "note",
      mode: testMode(),
      extensions: [{ nodes: [LexicalDocNode] }],
    });
    expect(() => syncLexicalWithDoc(editor, manual)).toThrow(
      /createLexicalDocNodeConfig/,
    );
    expect(editor.getEditorState()).toBe(before);

    const doc = new Doc(
      createLexicalDocNodeConfig({ type: "note", mode: testMode() }),
    );
    const unbind = syncLexicalWithDoc(editor, doc);
    editor.update(
      () => {
        $getRoot().setDirection("rtl");
      },
      { discrete: true },
    );
    doc.forceCommit();
    expect(doc.toJSON()[1]).toStrictEqual({ direction: "rtl" });
    unbind();
  });

  test("the document type must be passed to the factory", () => {
    const doc = new Doc({
      ...createLexicalDocNodeConfig({ mode: testMode() }),
      type: "note",
    });
    expect(() => syncLexicalWithDoc(createEditor(), doc)).toThrow(
      /createLexicalDocNodeConfig/,
    );
  });

  test("a call of 0.5, without a config, says that a mode is needed", () => {
    // @ts-expect-error the config, with its `mode`, is required.
    const config = createLexicalDocNodeConfig();
    expect(() => new Doc(config)).toThrowError(
      "A Doc needs a mode in its config: mode: ordered() or crdt().",
    );
  });

  test.todo("no doc provided", () => {
    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    const doc = createLexicalDoc();
    syncLexicalWithDoc(editor, doc);
    expect(doc).toBeInstanceOf(Doc);
    const jsonEditorState = editor.getEditorState().toJSON();
    expect(jsonEditorState).toStrictEqual({
      root: {
        children: [],
        direction: null,
        format: "",
        indent: 0,
        textFormat: undefined,
        textStyle: undefined,
        type: "root",
        version: 1,
      },
    });
    const rootJson = JSON.stringify(jsonEditorState.root);
    expect(rootJson).toStrictEqual(
      '{"children":[],"direction":null,"format":"","indent":0,"type":"root","version":1}',
    );
  });

  test("doc provided", () => {
    const doc = createLexicalDoc();
    const paragraphJson: SerializedParagraphNode = {
      type: "paragraph",
      version: 1,
      children: [],
      format: "",
      indent: 0,
      direction: "ltr",
      textFormat: 0,
      textStyle: "",
    };
    const textJson: SerializedTextNode = {
      type: "text",
      version: 1,
      text: "Hello, world!",
      detail: 0,
      format: 0,
      mode: "normal",
      style: "",
    };

    const dnParagraph1 = doc.createNode(LexicalDocNode);
    const dnParagraph2 = doc.createNode(LexicalDocNode);
    const dnText1 = doc.createNode(LexicalDocNode);
    const dnText2 = doc.createNode(LexicalDocNode);

    setLexicalJson(dnParagraph1, paragraphJson);
    setLexicalJson(dnParagraph2, paragraphJson);
    setLexicalJson(dnText1, textJson);
    setLexicalJson(dnText2, textJson);

    dnParagraph1.append(dnText1);
    dnParagraph2.append(dnText2);
    doc.root.append(dnParagraph1, dnParagraph2);

    assertJson(doc, [
      "root",
      {},
      [
        [
          "l",
          { k: '"paragraph"', direction: '"ltr"' },
          [["l", { t: '"Hello, world!"' }]],
        ],
        [
          "l",
          { k: '"paragraph"', direction: '"ltr"' },
          [["l", { t: '"Hello, world!"' }]],
        ],
      ],
    ]);

    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    syncLexicalWithDoc(editor, doc);
    expect(doc).toBeInstanceOf(Doc);
    const jsonEditorState = editor.getEditorState().toJSON();
    expect(jsonEditorState).toStrictEqual({
      root: {
        children: [
          { ...paragraphJson, children: [textJson] },
          { ...paragraphJson, children: [textJson] },
        ],
        direction: null,
        format: "",
        indent: 0,
        textFormat: undefined,
        textStyle: undefined,
        type: "root",
        version: 1,
      },
    });
  });
});
