import { describe, expect, expectTypeOf, test } from "vitest";
import {
  Doc,
  defineNode,
  dynamicKeys,
  number,
  string,
  text,
  type DocConfig,
} from "@docukit/docnode";
import { applyInServerOrder, checkUndoManager, readable } from "./utils.js";

const Shape = defineNode({
  type: "shape",
  state: { name: string(""), props: dynamicKeys(number(0)) },
});

const config = {
  id: "01kc52hq2wb2tqdx9yeh0r5k4t",
  type: "root",
  extensions: [{ nodes: [Shape] }],
} satisfies DocConfig;

/** A document with one shape, saved. */
function savedShape() {
  const doc = new Doc(config);
  doc.root.append(doc.createNode(Shape));
  doc.forceCommit();
  return doc.toJSON();
}

const shapeOf = (doc: Doc) => {
  const node = doc.root.first;
  if (!node?.is(Shape)) throw new Error("Expected a shape");
  return node;
};

describe("dynamicKeys", () => {
  test("reaches any name with the definition of its keys", () => {
    const doc = new Doc(config);
    checkUndoManager(2, doc, () => {
      const shape = doc.createNode(Shape);
      doc.root.append(shape);
      const { props } = shape.state;
      expectTypeOf(props.get("width")).toEqualTypeOf<number>();
      expect(props.get("width")).toBe(0);
      expect(props.keys()).toStrictEqual([]);
      props.set("width", 10);
      props.set("height", 5);
      doc.forceCommit();
      expect(props.get("width")).toBe(10);
      expect(props.keys()).toStrictEqual(["width", "height"]);
      // The default is no value.
      props.set("height", 0);
      expect(props.keys()).toStrictEqual(["width"]);
    });
  });

  test("two people who set two names both keep theirs", () => {
    const { server, replicas } = applyInServerOrder(
      config,
      savedShape(),
      (doc) => shapeOf(doc).state.props.set("width", 10),
      (doc) => shapeOf(doc).state.props.set("height", 5),
    );
    for (const doc of [server, ...replicas]) {
      expect(shapeOf(doc).state.props.get("width")).toBe(10);
      expect(shapeOf(doc).state.props.get("height")).toBe(5);
    }
  });

  test("a stored document writes each name once, with the keys of its type", () => {
    const doc = new Doc(config);
    const shapes = [doc.createNode(Shape), doc.createNode(Shape)];
    doc.root.append(...shapes);
    shapes[0]!.state.props.set("width", 10);
    shapes[1]!.state.props.set("width", 20);
    shapes[1]!.state.name.set("box");
    doc.forceCommit();
    const json = doc.toJSON();
    expect(readable(json)[2]).toStrictEqual([["shape", "name", "width"]]);
    const loaded = Doc.fromJSON(config, json);
    loaded.forceCommit();
    expect(shapeOf(loaded).state.props.get("width")).toBe(10);
    expect(loaded.toJSON()).toStrictEqual(json);
    // A name no node has any more is left out of the next load's types.
    for (const shape of shapes) shape.state.props.set("width", 0);
    doc.forceCommit();
    const reloaded = Doc.fromJSON(config, doc.toJSON());
    reloaded.forceCommit();
    const cleared = reloaded.toJSON();
    expect(readable(cleared)[2]).toStrictEqual([["shape", "name"]]);
  });

  test("a name is not a declared key, nor a key every object has", () => {
    const { props } = new Doc(config).createNode(Shape).state;
    expect(() => props.set("name", 1)).toThrowError(
      "'name' is a declared key of the node type: it is not one of its dynamic keys.",
    );
    expect(() => props.get("toString")).toThrowError(
      "Invalid state key: 'toString' is a key that every object has.",
    );
  });

  test("a stored document cannot give a name that every object has", () => {
    const doc = Doc.fromJSON(config, savedShape());
    shapeOf(doc).state.props.set("width", 10);
    doc.forceCommit();
    const json = doc.toJSON();
    if (json.length === 2) throw new Error("Expected the long form");
    expect(json[2]).toStrictEqual([["shape", "name", "width"]]);
    json[2] = [["shape", "name", "__proto__"]];
    expect(() => Doc.fromJSON(config, json)).toThrowError(
      "Invalid state key: '__proto__' is a key that every object has.",
    );
  });

  test("a type has at most one, and it is not a text", () => {
    const Twice = defineNode({
      type: "twice",
      state: { a: dynamicKeys(number(0)), b: dynamicKeys(number(0)) },
    });
    expect(
      () => new Doc({ type: "root", extensions: [{ nodes: [Twice] }] }),
    ).toThrowError("Node type 'twice' has two keys of dynamicKeys(): a and b.");
    const Texts = defineNode({
      type: "texts",
      state: { a: dynamicKeys(text()) },
    });
    expect(
      () => new Doc({ type: "root", extensions: [{ nodes: [Texts] }] }),
    ).toThrowError(
      "The key 'a' of node type 'texts' cannot be dynamicKeys(text()).",
    );
  });

  test("its key collides with a key of another definition of the type", () => {
    const Other = defineNode({ type: "shape", state: { props: number(0) } });
    expect(
      () => new Doc({ type: "root", extensions: [{ nodes: [Shape, Other] }] }),
    ).toThrowError(/share the state property props/);
  });
});
