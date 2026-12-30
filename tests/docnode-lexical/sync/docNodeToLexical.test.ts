import {
  $getRoot,
  createEditor,
  type ParagraphNode,
  type SerializedParagraphNode,
} from "lexical";
import { describe, expect, test } from "vitest";

import { syncLexicalWithDoc, LexicalDocNode } from "@docukit/docnode-lexical";
import { createLexicalDoc, setLexicalJson } from "../utils.js";

describe("docnode to lexical sync", () => {
  test("add paragraph to empty doc", () => {
    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    const doc = createLexicalDoc();
    syncLexicalWithDoc(editor, doc);

    // Initially empty
    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(0);
    });

    // Add a paragraph in DocNode
    const paragraphJson: SerializedParagraphNode = {
      children: [],
      direction: "ltr",
      format: "",
      indent: 0,
      textFormat: 0,
      textStyle: "",
      type: "paragraph",
      version: 1,
    };

    const dnParagraph = doc.createNode(LexicalDocNode);
    setLexicalJson(dnParagraph, paragraphJson);
    doc.root.append(dnParagraph);
    doc.forceCommit(); // Force DocNode to commit and trigger onChange

    // Should sync to Lexical
    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(1);
      const firstChild = root.getFirstChild();
      expect(firstChild?.getType()).toBe("paragraph");
    });
  });

  test("add text to paragraph", () => {
    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    const doc = createLexicalDoc();
    syncLexicalWithDoc(editor, doc);

    // Create paragraph with text in DocNode
    const paragraphJson: SerializedParagraphNode = {
      children: [],
      direction: "ltr",
      format: "",
      indent: 0,
      textFormat: 0,
      textStyle: "",
      type: "paragraph",
      version: 1,
    };

    const dnParagraph = doc.createNode(LexicalDocNode);
    setLexicalJson(dnParagraph, { ...paragraphJson, text: "Hello, world!" });
    doc.root.append(dnParagraph);
    doc.forceCommit();

    // Verify structure in Lexical
    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(1);

      const paragraph = root.getFirstChild() as ParagraphNode | undefined;
      expect(paragraph?.getType()).toBe("paragraph");
      expect(paragraph?.getChildrenSize()).toBe(1);

      const text = paragraph?.getFirstChild();
      expect(text?.getType()).toBe("text");
      expect(text?.getTextContent()).toBe("Hello, world!");
    });
  });

  test("add multiple paragraphs", () => {
    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    const doc = createLexicalDoc();
    syncLexicalWithDoc(editor, doc);

    // Create two paragraphs in DocNode
    const paragraphJson: SerializedParagraphNode = {
      children: [],
      direction: "ltr",
      format: "",
      indent: 0,
      textFormat: 0,
      textStyle: "",
      type: "paragraph",
      version: 1,
    };

    const dnP1 = doc.createNode(LexicalDocNode);
    const dnP2 = doc.createNode(LexicalDocNode);

    setLexicalJson(dnP1, { ...paragraphJson, text: "First" });
    setLexicalJson(dnP2, { ...paragraphJson, text: "Second" });

    doc.root.append(dnP1, dnP2);
    doc.forceCommit();

    // Verify both paragraphs in Lexical
    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(2);

      const children = root.getChildren();
      expect(children[0]?.getTextContent()).toBe("First");
      expect(children[1]?.getTextContent()).toBe("Second");
    });
  });

  test("update existing text", () => {
    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    const doc = createLexicalDoc();
    syncLexicalWithDoc(editor, doc);

    // Create initial paragraph with text
    const paragraphJson: SerializedParagraphNode = {
      children: [],
      direction: "ltr",
      format: "",
      indent: 0,
      textFormat: 0,
      textStyle: "",
      type: "paragraph",
      version: 1,
    };

    const dnParagraph = doc.createNode(LexicalDocNode);
    setLexicalJson(dnParagraph, { ...paragraphJson, text: "Initial" });
    doc.root.append(dnParagraph);
    doc.forceCommit();

    // Verify initial state
    editor.getEditorState().read(() => {
      const root = $getRoot();
      const text = (
        root.getFirstChild() as ParagraphNode | undefined
      )?.getFirstChild();
      expect(text?.getTextContent()).toBe("Initial");
    });

    // Update the text in DocNode
    dnParagraph.state.t.set("Updated");
    doc.forceCommit();

    // Verify updated state in Lexical
    editor.getEditorState().read(() => {
      const root = $getRoot();
      const text = (
        root.getFirstChild() as ParagraphNode | undefined
      )?.getFirstChild();
      expect(text?.getTextContent()).toBe("Updated");
    });
  });

  test("remove paragraph", () => {
    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    const doc = createLexicalDoc();
    syncLexicalWithDoc(editor, doc);

    // Create two paragraphs
    const paragraphJson: SerializedParagraphNode = {
      children: [],
      direction: "ltr",
      format: "",
      indent: 0,
      textFormat: 0,
      textStyle: "",
      type: "paragraph",
      version: 1,
    };

    const dnP1 = doc.createNode(LexicalDocNode);
    const dnP2 = doc.createNode(LexicalDocNode);

    setLexicalJson(dnP1, { ...paragraphJson, text: "First" });
    setLexicalJson(dnP2, { ...paragraphJson, text: "Second" });

    doc.root.append(dnP1, dnP2);
    doc.forceCommit();

    // Verify initial state
    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(2);
    });

    // Remove first paragraph from DocNode
    dnP1.delete();
    doc.forceCommit();

    // Verify only second paragraph remains in Lexical
    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(1);
      const text = (
        root.getFirstChild() as ParagraphNode | undefined
      )?.getFirstChild();
      expect(text?.getTextContent()).toBe("Second");
    });
  });

  test("complex edit sequence", () => {
    const editor = createEditor({
      namespace: "MyEditor",
      onError: (error) => {
        console.error(error);
      },
    });
    const doc = createLexicalDoc();
    syncLexicalWithDoc(editor, doc);

    const paragraphJson: SerializedParagraphNode = {
      children: [],
      direction: "ltr",
      format: "",
      indent: 0,
      textFormat: 0,
      textStyle: "",
      type: "paragraph",
      version: 1,
    };

    // Step 1: Add initial content
    const dnP1 = doc.createNode(LexicalDocNode);
    const dnP2 = doc.createNode(LexicalDocNode);

    setLexicalJson(dnP1, { ...paragraphJson, text: "One" });

    setLexicalJson(dnP2, { ...paragraphJson, text: "Two" });

    doc.root.append(dnP1, dnP2);
    doc.forceCommit();

    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(2);
    });

    // Step 2: Add paragraph in the middle
    const dnPNew = doc.createNode(LexicalDocNode);
    setLexicalJson(dnPNew, { ...paragraphJson, text: "Middle" });
    dnP1.insertAfter(dnPNew);
    doc.forceCommit();

    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(3);
      const children = root.getChildren();
      expect(children[1]?.getTextContent()).toBe("Middle");
    });

    // Step 3: Remove middle paragraph
    dnPNew.delete();
    doc.forceCommit();

    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getChildrenSize()).toBe(2);
      const children = root.getChildren();
      expect(children[0]?.getTextContent()).toBe("One");
      expect(children[1]?.getTextContent()).toBe("Two");
    });
  });
});
