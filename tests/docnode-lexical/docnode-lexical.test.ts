import { test, expect, describe } from "vitest";
import { Doc } from "@docukit/docnode";
import { syncLexicalWithDoc, LexicalDocNode } from "@docukit/docnode-lexical";
import { assertJson } from "../docnode/utils.js";
import { createLexicalDoc, setLexicalJson } from "./utils.js";
import {
  createEditor,
  type SerializedParagraphNode,
  type SerializedTextNode,
} from "lexical";

describe("docnode to lexical", () => {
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
          { y: '"paragraph"', direction: '"ltr"' },
          [["l", { t: '"Hello, world!"' }]],
        ],
        [
          "l",
          { y: '"paragraph"', direction: '"ltr"' },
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
