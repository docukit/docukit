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
    assertJson(doc, ["root", {}, [["l", { j: rootJson }]]]);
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

    // As `setLexicalJson` stores them: the type in `y` (left out for
    // `text`), the text in `t`, and the other props in `j`.
    const {
      type,
      version: _version,
      children: _children,
      ...paragraphProps
    } = paragraphJson;
    const paragraphState = {
      y: JSON.stringify(type),
      j: JSON.stringify(paragraphProps),
    };
    const { type: _type, version: _v, text, ...textProps } = textJson;
    const textState = { j: JSON.stringify(textProps), t: JSON.stringify(text) };
    assertJson(doc, [
      "root",
      {},
      [
        ["l", paragraphState, [["l", textState]]],
        ["l", paragraphState, [["l", textState]]],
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
