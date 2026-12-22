import {
  type DocConfig,
  type IntersectionOf,
  type JsonDoc,
  type JsonDocNode,
  type NodeDefinition,
  type ResolvedNodeDefinition,
  type Json,
  type IterableOptions,
  type UnsafeDefinition,
  type Find,
  type Diff,
  type NodeState,
  type DefaultStateMethods,
  type ChangeEvent,
  type NodeIdGenerator,
  type TransactionFlags,
  type StateDefinition,
  type TextEngine,
  type AdditionalState,
  type AdditionalStateMethods,
} from "./types.js";
import {
  detachRange,
  withTransaction,
  isObjectEmpty,
  freezeInDev,
  equalJson,
  ULID_REGEX,
  defineNode,
  ownId,
  ownKey,
  textEngines,
} from "./utils.js";
import * as ops from "./operations.js";
import { readInts, writeInts } from "./ints.js";
import {
  MAX_STORED_NODES,
  readColumn,
  readSessions,
  readIdColumns,
  writeColumn,
  writeSessions,
  writeIdColumns,
} from "./columns.js";
import {
  MAX_CLOCK,
  MAX_SESSION_LENGTH,
  NodeIds,
  numberToBase64,
  ulid,
} from "./idGenerator.js";
import { UndoManager } from "./undoManager.js";
import type { Run } from "./modes/ordered/text.js";
import type { Letters } from "./text/runs.js";
import type { Splice } from "./text/methods.js";
import type { ModeEngine } from "./modes/mode.js";
import type { CrdtDoc } from "./modes/crdt/index.js";

/** Where a node keeps its document (see `DocNode.doc`). */
const DOC: unique symbol = Symbol("doc");
/** Where a node's `state` keeps the node (see `Doc`). */
const STATE_NODE: unique symbol = Symbol("node");
/**
 * The state of a node without values: it gets its own object (`_values`)
 * only when one is set, so a node without state does not carry an empty one.
 */
const NO_STATE = Object.freeze({});
/** The class of the state objects of each type, shared by all documents. */
const stateClasses = new Map<string, new () => Record<string, unknown>>();
const stateClass = (type: string) => {
  let Values = stateClasses.get(type);
  if (!Values) {
    Values = class {
      [key: string]: unknown;
    };
    stateClasses.set(type, Values);
  }
  return Values;
};
/** What `node.state[key]` gives. */
type StateKeyMethods = NodeState.Methods<UnsafeDefinition>[string];

export class DocNode<T extends NodeDefinition = NodeDefinition> {
  /** The node's id, or undefined until it is inserted into the document. */
  protected _id: string | undefined;
  readonly type: string;
  // It needs to be `protected` instead of `privated` to be compiled so that
  // ts does not infer `Record<never, string>` outside this package. See:
  // https://discord.com/channels/508357248330760243/1377072249252741160
  // https://github.com/microsoft/TypeScript/issues/38953#issuecomment-649839415
  protected readonly _state: NodeState.State<T>;
  readonly parent: DocNode | undefined;
  readonly prev: DocNode | undefined;
  readonly next: DocNode | undefined;
  readonly first: DocNode | undefined;
  readonly last: DocNode | undefined;
  // A symbol key instead of a property defined per node: assigning it costs
  // nothing, it stays out of `Object.keys` and JSON, and unlike a private
  // field (`#doc`) it can be read through a Proxy (Vue, MobX, Valtio).
  readonly [DOC]: Doc;
  /**
   * The index of the node's session in the document's table (`NodeIds`), or
   * -1 when its id is of another form. With `_clock`, it is the id as numbers.
   */
  protected _session: number;
  protected _clock: number;

  private constructor(
    doc: Doc,
    type: string,
    id?: string,
    session = -1,
    clock = 0,
  ) {
    this.type = type;
    this._state = NO_STATE;
    this[DOC] = doc;
    this._id = id;
    this._session = session;
    this._clock = clock;
  }

  /**
   * The node's id. A node gets it when it is inserted into the document, not
   * when `createNode` makes it: a batch writes only its first new id and the
   * receiver counts the rest, so new ids must follow the order of the rows.
   *
   * @throws if the node was never inserted.
   */
  get id() {
    const id = this._id;
    if (id === undefined)
      throw new Error(
        `A node of type '${this.type}' has no id until it is inserted into the document.`,
      );
    return id;
  }

  get doc() {
    return this[DOC];
  }

  /** Gives the node the next id of the document, if it has none yet. */
  private _takeId() {
    if (this._id !== undefined) return;
    const doc = this[DOC];
    const ids = doc["_nodeIds"];
    if (ids && doc["_compactIds"]) {
      this._session = ids["_index"];
      this._clock = ids["_made"];
      this._id = ids.generate();
    } else this._id = ownId(doc["_idGen"].generate());
  }

  /** Whether the node is in the document. */
  private _isAttached() {
    const id = this._id;
    return id !== undefined && this[DOC]["_nodeMap"].has(id);
  }

  /**
   * The document's own object of this node: when an undo puts a deleted node
   * back, the document has a new object with its id. This one if it has none.
   */
  private _current(): DocNode {
    const id = this._id;
    const own = id === undefined ? undefined : this[DOC]["_nodeMap"].get(id);
    return own ?? this;
  }

  /**
   * The node's state to write to. Its first value gives it an object of the
   * class of its type (`stateClass`): V8 then fits that object to the keys
   * its type uses (slack tracking), where an object literal always reserves
   * 4 of them.
   */
  private _values(): Record<string, unknown> {
    if (this._state === NO_STATE) {
      const Values = stateClass(this.type);
      // @ts-expect-error - read-only property
      this._state = new Values();
    }
    return this._state;
  }

  /**
   * Links the node between `prev` and `next` under `parent`, and with
   * `attached` (a parent in the document) puts it and its descendants in the
   * document's map.
   */
  private _attachNode(
    parent: DocNode,
    prev: DocNode | undefined,
    next: DocNode | undefined,
    attached: boolean,
  ) {
    if (attached) this._register(this.doc["_nodeMap"]);
    this._set("parent", parent);
    this._set("prev", prev);
    this._set("next", next);
  }

  /** Puts the node and its descendants in `map`, without an iterator. */
  private _register(map: Map<string, DocNode>) {
    map.set(this.id, this);
    for (let child = this.first; child; child = child.next)
      child._register(map);
  }

  get state(): NodeState.Methods<T> {
    return this.doc["_resolvedNodeDefs"]
      .get(this.type)!
      .methods(this) as NodeState.Methods<T>;
  }

  /**
   * The keys of the node that its type does not declare in `state`, each
   * read and written with the type's `additionalState` definition.
   *
   * @throws if the node's type has no `additionalState`.
   */
  get additionalState(): NodeState.Additional<T> {
    const additional = this.doc["_resolvedNodeDefs"].get(this.type)!.additional;
    if (!additional)
      throw new Error(`Node type '${this.type}' has no additionalState.`);
    return additional.methods(this) as NodeState.Additional<T>;
  }

  private _set(
    prop: "parent" | "prev" | "next" | "first" | "last",
    node: DocNode | undefined,
  ) {
    // @ts-expect-error - read-only property
    this[prop] = node;
  }

  is<
    K extends string,
    NDs extends [NodeDefinition<K>, ...NodeDefinition<NDs[0]["type"]>[]],
  >(...nodeDefs: NDs): this is DocNode<IntersectionOf<NDs>> {
    // TODO:
    // 1. check that every nodeDef is registered
    // 2. check that the first nodeDef matches the node's type
    return nodeDefs[0]?.type === this.type;
  }

  // TO-DECIDE: maybe/someday
  // changeType(_newData: DocNode) {
  //   throw new Error("Not implemented yet");
  //   // this._data = newData;
  // }

  /**
   * Adds nodes as last children of this node
   */
  append(...nodes: DocNode[]) {
    this.doc["_insertRange"](this, "append", nodes);
  }

  /**
   * Adds nodes as first children of this node
   */
  prepend(...nodes: DocNode[]) {
    this.doc["_insertRange"](this, "prepend", nodes);
  }

  /**
   * Inserts nodes after this node
   * @throws If the node is the root node.
   */
  insertAfter(...nodes: DocNode[]) {
    this.doc["_insertRange"](this, "after", nodes);
  }

  /**
   * Inserts nodes before this node
   * @throws If the node is the root node.
   */
  insertBefore(...nodes: DocNode[]) {
    this.doc["_insertRange"](this, "before", nodes);
  }

  /**
   * delete the node and all its descendants.
   * @throws If the node is the root node.
   */
  delete() {
    this.to(this).delete();
  }

  /**
   * Deletes the children and descendants of this node.
   */
  deleteChildren() {
    const first = this.first;
    if (!first && this.doc["_lifeCycleStage"] === "change")
      throw new Error("You can't trigger an update inside a change event");
    first?.to(this.last!).delete();
  }

  /**
   * Replaces this node with the provided nodes.
   * @throws if the node is the root node.
   */
  replace(...nodes: DocNode[]) {
    this.to(this).replace(...nodes);
  }

  /**
   * Deletes the children of this node and adds the provided nodes as children.
   */
  replaceChildren(...nodes: DocNode[]) {
    if (this.first) this.first.to(this.last!).replace(...nodes);
    else this.append(...nodes);
  }

  /**
   * Moves this node to the target node in the provided position.
   * @throws if target is the same node or one of its descendants.
   */
  move(target: DocNode, position: "append" | "prepend" | "before" | "after") {
    this.to(this).move(target, position);
  }

  /**
   * Copies this node to the target node in the provided position.
   * The copied node will be the same except for the id, which will receive a new one.
   */
  copy(target: DocNode, position: "append" | "prepend" | "before" | "after") {
    this.to(this).copy(target, position);
  }

  /**
   * Returns a proxy object that allows to delete, replace, move and copy
   * the range of nodes from this node to the provided later sibling.
   * Any of those methods will throw an error if the argument `laterSibling`
   * is not a later sibling of this node or the same node
   *
   * @param laterSibling - The node that marks the end of the range.
   * @returns A proxy object with methods to modify the range of nodes.
   *
   */
  to(laterSibling: DocNode) {
    const doc = this.doc;
    // TODO: see tests
    // this.to(laterSibling).forEach((node) => {
    //   if (!this.doc["_nodeMap"].has(node.id))
    //     throw new Error(
    //       `For now, it's not allowed to delete, replace, move, or copy nodes that haven't been attached to the document yet. The node ${node.id} is not attached to the document.`,
    //     );
    // );

    const find: Find = (predicate: (node: DocNode) => unknown) => {
      let current: DocNode = this;
      while (true) {
        if (predicate(current)) return current;
        if (current === laterSibling) break;
        if (!current.next)
          throw new Error(
            `Node '${laterSibling.id}' is not a later sibling of '${this.id}'`,
          );
        current = current.next;
      }
      return undefined;
    };

    return {
      /**
       * Deletes the range of nodes from this node to the later sibling.
       */
      delete: () =>
        withTransaction(doc, () => {
          if (this === this.doc.root)
            throw new Error("Root node cannot be deleted");
          const first = doc["_live"](this);
          const last = doc["_live"](laterSibling);
          if (first !== this || last !== laterSibling) {
            first.to(last).delete();
            return;
          }
          doc["_mode"].delete(doc, this, laterSibling);
          this.to(laterSibling).forEach((node) => {
            node.descendants({ includeSelf: true }).forEach((node) => {
              void this.doc["_nodeMap"].delete(node.id);
            });
          });
        }),
      /**
       * Replaces the range of nodes from this node to the later sibling with the provided nodes.
       */
      replace: (...nodes: DocNode[]) => {
        // TODO: Possible micro-optimization: make delete depend on
        // replace to avoid changing siblings' prev and next twice
        const first = doc["_live"](this);
        const last = doc["_live"](laterSibling);
        if (first !== this || last !== laterSibling) {
          first.to(last).replace(...nodes);
          return;
        }
        this.to(laterSibling).delete();
        if (this.prev) this.prev.insertAfter(...nodes);
        else if (laterSibling.next) laterSibling.next.insertBefore(...nodes);
        else this.parent!.append(...nodes);
      },
      /**
       * Moves the range of nodes from this node to the later sibling to the target node in the provided position.
       * @throws if target is in range or is a descendant of one of its nodes
       */
      move: (
        target: DocNode,
        position: "append" | "prepend" | "before" | "after",
      ) =>
        withTransaction(doc, () => {
          // PART 1: Validations
          const first = doc["_live"](this);
          const last = doc["_live"](laterSibling);
          const to = doc["_live"](target);
          if (first !== this || last !== laterSibling || to !== target) {
            first.to(last).move(to, position);
            return;
          }
          if (
            (position === "before" && target.prev === laterSibling) ||
            (position === "after" && target.next === this) ||
            (position === "append" && target.last === laterSibling) ||
            (position === "prepend" && target.first === this)
          )
            return;

          const nodes = new Set<DocNode>();
          this.to(laterSibling).forEach((node) => {
            if (node === target) throw new Error("Target is in the range");
            nodes.add(node);
          });
          // Check if the target is a descendant of the range
          if (target.ancestors().find((node) => nodes.has(node)))
            throw new Error("Target is descendant of the range");

          const newPrev =
            position === "append"
              ? target.last
              : position === "before"
                ? target.prev
                : position === "after"
                  ? target
                  : undefined;
          const newNext =
            position === "prepend"
              ? target.first
              : position === "after"
                ? target.next
                : position === "before"
                  ? target
                  : undefined;
          const newParent =
            position === "append" || position === "prepend"
              ? target
              : target.parent!;

          if (!newParent)
            throw new Error("You can't move before or after the root");

          // PART 2: Detach the range
          detachRange(this, laterSibling);

          // PART 3: Insert the range
          doc["_mode"].move(
            doc,
            this,
            laterSibling,
            newParent,
            newPrev,
            newNext,
            position,
            target,
          );

          this["_set"]("prev", newPrev);
          if (newPrev) newPrev["_set"]("next", this);
          else newParent["_set"]("first", this);
          laterSibling["_set"]("next", newNext);
          if (newNext) newNext["_set"]("prev", laterSibling);
          else newParent["_set"]("last", laterSibling);

          if (this.parent !== newParent) {
            this.to(laterSibling).forEach((node) => {
              node["_set"]("parent", newParent);
            });
          }
        }),
      /**
       * Copies the range of nodes from this node to the later sibling to the target node in the provided position.
       */
      copy: (
        target: DocNode,
        position: "append" | "prepend" | "before" | "after",
      ) => {
        withTransaction(doc, () => {
          const clone = (node: DocNode) => {
            const newNode = new DocNode(doc, node.type);
            for (const key in node["_state"]) {
              // A copy, through its JSON text.
              const copy = JSON.parse(ops.stringifyStateKey(node, key)) as Json;
              const parsed = ops.parseStateKey(newNode, key, copy);
              newNode["_values"]()[key] = parsed;
            }
            return newNode;
          };

          const traverse = (parent: DocNode, newParent: DocNode): void => {
            if (!parent.first) return;

            const clonedChildren: DocNode[] = [];
            let current: DocNode | undefined = parent.first;
            while (current) {
              const newNode = clone(current);
              clonedChildren.push(newNode);
              traverse(current, newNode);
              current = current.next;
            }

            doc["_insertRange"](newParent, "append", clonedChildren);
          };

          const topLevelClonedNodes: DocNode[] = [];
          this.to(laterSibling).forEach((topLevelNode) => {
            const newTopLevelNode = clone(topLevelNode);
            topLevelClonedNodes.push(newTopLevelNode);
            traverse(topLevelNode, newTopLevelNode);
          });

          doc["_insertRange"](target, position, topLevelClonedNodes);
        });
      },

      /**
       * Iterates over the range of nodes from this node to the later sibling.
       */
      forEach: (callback: (node: DocNode) => void) => {
        let current: DocNode = this;
        while (true) {
          callback(current);
          if (current === laterSibling) break;
          if (!current.next)
            throw new Error(
              `Node '${laterSibling.id}' is not a later sibling of '${this.id}'`,
            );
          current = current.next;
        }
      },
      find,
    };
  }

  children(options: IterableOptions = { includeSelf: false }) {
    const find: Find = (predicate: (node: DocNode) => unknown) => {
      if (options.includeSelf && predicate(this)) return this;
      let current = this.first;
      while (current) {
        if (predicate(current)) return current;
        current = current.next;
      }
      return undefined;
    };

    return {
      forEach: (callback: (node: DocNode) => void) => {
        if (options.includeSelf) {
          callback(this);
        }
        let current = this.first;
        while (current) {
          callback(current);
          current = current.next;
        }
      },
      find,
    };
  }

  ancestors(options: IterableOptions = { includeSelf: false }) {
    const find: Find = (predicate: (node: DocNode) => unknown) => {
      let current = options.includeSelf ? this : this.parent;
      while (current) {
        if (predicate(current)) return current;
        current = current.parent;
      }
      return undefined;
    };

    return {
      forEach: (callback: (node: DocNode, index: number) => void) => {
        let current = options.includeSelf ? this : this.parent;
        let index = 0;
        while (current) {
          callback(current, index);
          current = current.parent;
          index++;
        }
      },
      find,
    };
  }

  /**
   * Returns iterable methods `forEach` and `find`
   * over the descendants of this node.
   */
  descendants(options: IterableOptions = { includeSelf: false }) {
    const forEach = (callback: (node: DocNode, deepLevel: number) => void) => {
      const traverse = (node: DocNode | undefined, deepLevel: number): void => {
        let current = node;
        while (current) {
          callback(current, deepLevel);
          traverse(current.first, deepLevel + 1);
          current = current.next;
        }
      };
      if (options.includeSelf) callback(this, 0);
      traverse(this.first, 1);
    };

    const find: Find = (
      predicate: (node: DocNode) => unknown,
    ): DocNode | undefined => {
      const traverse = (node: DocNode | undefined): DocNode | undefined => {
        let current = node;
        while (current) {
          if (predicate(current)) return current;
          const hit = traverse(current.first);
          if (hit) return hit;
          current = current.next;
        }
        return undefined;
      };
      if (options.includeSelf && predicate(this)) return this;
      return traverse(this.first);
    };

    return { forEach, find };
  }

  prevSiblings(options: IterableOptions = { includeSelf: false }) {
    const find: Find = (predicate: (node: DocNode) => unknown) => {
      let current = options.includeSelf ? this : this.prev;
      while (current) {
        if (predicate(current)) return current;
        current = current.prev;
      }
      return undefined;
    };

    return {
      forEach: (callback: (node: DocNode) => void) => {
        let current = options.includeSelf ? this : this.prev;
        while (current) {
          callback(current);
          current = current.prev;
        }
      },
      find,
    };
  }

  nextSiblings(options: IterableOptions = { includeSelf: false }) {
    const find: Find = (predicate: (node: DocNode) => unknown) => {
      let current = options.includeSelf ? this : this.next;
      while (current) {
        if (predicate(current)) return current;
        current = current.next;
      }
      return undefined;
    };

    return {
      forEach: (callback: (node: DocNode) => void) => {
        let current = options.includeSelf ? this : this.next;
        while (current) {
          callback(current);
          current = current.next;
        }
      },
      find,
    };
  }

  toJSON(): JsonDocNode<T> {
    return [this.id, this.type, this._stateJson() as NodeState.Jsonified<T>];
  }

  /**
   * Takes the values of `node`, but not its texts (see `copyDeletedToDiff`).
   */
  private _takeState(node: DocNode) {
    const textKeys = this.doc["_resolvedNodeDefs"].get(this.type)!.textKeys;
    const values = node._values();
    for (const key in values)
      if (!textKeys?.includes(key)) this._values()[key] = values[key];
  }

  /**
   * Each value that is not the default, as JSON (see `ops.stateKeyToJson`).
   * Without `withText`, it leaves out the texts: operations insert their
   * letters instead (see `modes/ordered/text.ts`).
   */
  private _stateJson(withText = true): Record<string, Json> {
    const jsonState: Record<string, Json> = {};
    const definition = this.doc["_resolvedNodeDefs"].get(this.type)!;
    const textKeys = withText ? undefined : definition.textKeys;
    for (const key in this._state) {
      if (textKeys?.includes(key)) continue;
      const json = ops.stateKeyToJson(this, key);
      if (!equalJson(json, ops.defaultJsonOf(definition, key)))
        jsonState[key] = json;
    }
    return jsonState;
  }
}

export class Doc {
  // private readonly _subDocs = new Map<string, Doc>();
  // private readonly _parentDoc?: Doc;
  protected _nodeDefs: Set<NodeDefinition>;
  private _resolvedNodeDefs: Map<string, ResolvedNodeDefinition>;
  private _strictMode: boolean;
  protected _nodeMap = new Map<string, DocNode>();
  protected _changeListeners = new Set<(ev: ChangeEvent) => void>();
  /**
   * The listener of an enabled undo manager. It is not in `_changeListeners`:
   * it needs only the flags (it reads `_inverseOperations` itself) and it
   * ignores a load, so a load with no other listener is not recorded (see
   * `_recordLoad`).
   */
  protected _undoListener: ((flags: TransactionFlags) => void) | undefined;
  private _normalizeListeners = new Set<(ev: { diff: Diff }) => void>();
  private _lifeCycleStage:
    | "init"
    | "idle"
    | "update"
    | "normalize"
    | "normalize2"
    | "change"
    | "disposed" = "idle";
  protected _operations: ops.DocDraft = [[], new Map()];
  protected _inverseOperations: ops.DocDraft = [[], new Map()];
  protected _transactionFlags: TransactionFlags;
  private _isForceCommitCallback = false;
  /**
   * The microtask that commits a transaction: one function per document, not
   * a closure per transaction. A forceCommit can put the stage into idle mode
   * and there is no need to commit again.
   */
  private readonly _commitTask = () => {
    if (this._lifeCycleStage === "update") this.forceCommit();
  };
  /** Whether `fromJSON` loaded nodes that `_recordLoad` did not record yet. */
  protected _unrecordedLoad = false;
  protected _diff: Diff = {
    deleted: new Map(),
    inserted: new Set(),
    moved: new Set(),
    updated: new Set(),
  };
  protected _idGen: NodeIdGenerator;
  /** What texts need, if a registered node has a `text()` key. */
  protected _textEngine: TextEngine | undefined;
  /** The letters of the texts by id, made when needed (see `modes/ordered/text.ts`). */
  protected _letters: Letters<Run> | undefined;
  /** The changes of each text in the transaction (see `modes/ordered/text.ts`). */
  protected _textChanges: Map<DocNode, Map<string, Splice[]>> | undefined;
  /** The new nodes that others were moved into (see `addMovedInto`). */
  protected _movedInto: Set<DocNode> | undefined;
  /** The ids of the nodes that the transaction inserted and deleted. */
  protected _deletedNew: Set<string> | undefined;
  /**
   * The nodes that the transaction deleted and inserted again, as they were
   * when it deleted them (see `copyDeletedToDiff`).
   */
  protected _reinserted: Map<string, DocNode> | undefined;
  /**
   * The ids `session.clock` of this document's session: of its nodes, unless
   * a generator with `allNodes` makes them, and of the letters of its texts.
   */
  protected _nodeIds: NodeIds | undefined;
  /** Whether nodes take their ids from `_nodeIds` (see `_takeId`). */
  protected _compactIds = false;
  /** How operations travel and are applied (see `DocConfig.mode`). */
  protected readonly _mode: ModeEngine;
  /** What a document of `crdt()` keeps (see `modes/crdt/index.ts`). */
  protected _crdt: CrdtDoc | undefined;
  readonly root: DocNode;
  readonly undoManager: UndoManager;

  constructor(config: DocConfig) {
    // A config written for 0.5, or in JavaScript, may leave it out or give
    // `ordered` without calling it: say so, not that `_engine` is missing.
    const engine = config.mode?.["_engine"];
    if (!engine)
      throw new Error(
        "A Doc needs a mode in its config: mode: ordered() or crdt().",
      );
    this._mode = engine;
    this._nodeDefs = new Set();
    this._resolvedNodeDefs = new Map();
    const RootNode = defineNode({ type: config.type });
    const nodeDefs: UnsafeDefinition[] = [
      RootNode,
      ...config.extensions.flatMap((extension) => extension.nodes ?? []),
    ];
    this._strictMode = config.strictMode ?? true;

    nodeDefs.forEach((nodeDef) => {
      const resolvedNodeDef = this._resolvedNodeDefs.get(nodeDef.type) ?? {
        type: nodeDef.type,
        state: {},
        defaultState: {},
        defaultStrings: {},
        defaultJson: {},
        methods: undefined as unknown as ResolvedNodeDefinition["methods"],
        textKeys: undefined,
        additional: undefined,
      };

      for (const key in nodeDef.state) {
        const state = nodeDef.state[key]!;
        if (resolvedNodeDef.state[key] !== undefined) {
          throw new Error(
            [
              `Collision error: attempt to register 2 node definitions of type`,
              `'${nodeDef.type}' that share the state property ${key}. Remove`,
              `that and any other repeated states in either of the two node definitions.`,
            ].join(" "),
          );
        } else {
          resolvedNodeDef.state[key] = state;
          const defaults = defaultOf(state, nodeDef.type, key);
          resolvedNodeDef.defaultState[key] = defaults.value;
          resolvedNodeDef.defaultStrings[key] = defaults.stringified;
          resolvedNodeDef.defaultJson[key] = defaults.json;
          const textEngine = textEngines.get(state);
          if (textEngine) {
            // An insert at the start of a text names the key:
            // `next@node,key|text`, after the `N>` of letters that start
            // elsewhere.
            if (key.includes(",") || key.includes("|") || key.includes(">"))
              throw new Error(
                `The text key '${key}' of node type '${nodeDef.type}' cannot contain ',', '|' or '>'.`,
              );
            (resolvedNodeDef.textKeys ??= []).push(key);
            this._textEngine = this._mode.text ?? textEngine;
          }
        }
      }

      if (nodeDef.additionalState) {
        if (resolvedNodeDef.additional)
          throw new Error(
            `Node type '${nodeDef.type}' has two definitions of additionalState.`,
          );
        resolvedNodeDef.additional = additionalStateOf(
          nodeDef.type,
          nodeDef.additionalState,
          resolvedNodeDef.state,
        );
      }

      this._resolvedNodeDefs.set(nodeDef.type, resolvedNodeDef);
      this._nodeDefs.add(nodeDef);
      if (!nodeDef.type) throw new Error(`Node does not have a type property`);
    });

    this._resolvedNodeDefs.forEach((resolvedNodeDef) => {
      // `node.state` binds the methods of a key when that key is read: a
      // node has several keys, and most reads use one.
      class State {
        [key: string]: StateKeyMethods;
        readonly [STATE_NODE]: DocNode<UnsafeDefinition>;
        constructor(node: DocNode<UnsafeDefinition>) {
          this[STATE_NODE] = node;
        }
      }
      for (const key in resolvedNodeDef.state) {
        const definition = resolvedNodeDef.state[key]!;
        const textEngine = textEngines.get(definition) && this._textEngine;
        const methodsOf = textEngine
          ? (node: DocNode) => textEngine.methods(node, key)
          : stateKeyMethods(key, definition, resolvedNodeDef.defaultState[key]);
        Object.defineProperty(State.prototype, key, {
          enumerable: true,
          get(this: State) {
            return methodsOf(this[STATE_NODE]);
          },
        });
      }
      resolvedNodeDef.methods = (node: DocNode<UnsafeDefinition>) =>
        new State(node);
    });

    const idGen: NodeIdGenerator = config.nodeIdGenerator ?? {
      generate: ulid,
      validate: (id) => ULID_REGEX.test(id),
    };

    this._idGen = idGen;

    if (config.id && !idGen.validate(config.id)) {
      throw new Error(`Invalid document id: ${config.id}.`);
    }

    const id = ownId(config.id ?? idGen.generate());
    // @ts-expect-error - private constructor
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    this.root = new DocNode(this, config.type, id);
    this._nodeMap.set(id, this.root);
    // Letters have ids `session.clock` even when the nodes do not.
    this._compactIds = idGen.allNodes !== true;
    if (this._compactIds || this._textEngine) this._nodeIds = new NodeIds();
    this._mode.init?.(this);

    this._lifeCycleStage = "init";
    config.extensions.forEach((extension) => {
      extension.register?.(this);
    });
    this._lifeCycleStage = "idle";
    this._forceCommit(true);
    this.undoManager = new UndoManager(this, config.undoManager);
    this._transactionFlags = { skipUndo: true };
    // If the first tx happens in the same microtask the doc is created,
    // we can skip the undo manager for that tx.
    // This makes even more sense when you consider that Doc.fromJSON
    // is not undoable and does not commit a transaction.
    queueMicrotask(() => {
      if (this._lifeCycleStage === "idle" && this._transactionFlags?.skipUndo) {
        this._transactionFlags = {};
      }
    });
  }

  /**
   * A node another replica inserted (or an undo inserts again). If its id is
   * of this document's session but past what it made, another replica has
   * the same session, so this one takes a new one (see `NodeIds`).
   */
  private _insertedNode(id: string, type: string) {
    const ids = this._nodeIds;
    if (!ids || !this._compactIds) {
      this._validateNodeId(id);
      return this._storedNode(id, type, -1, 0);
    }
    if (ids.collides(id)) ids.renew();
    const session = ids.split(id);
    return this._storedNode(id, type, session, ids.splitClock);
  }

  getNodeById(docNodeId: string): DocNode | undefined {
    return this._nodeMap.get(docNodeId);
  }

  /**
   * Where the letter of `id` (see `TextMethods.idAt`) is now: the node and
   * the key of its text, and its index there. It follows the letter when it
   * moves to another text. `undefined` if the letter is not in the document
   * (deleted, or never received).
   *
   * @example
   * ```ts
   * // A cursor after the letter at 4, kept while other people type.
   * const after = p.state.body.idAt(4);
   * // ...later
   * const letter = doc.getLetterById(after);
   * const cursor = letter && letter.index + 1;
   * ```
   */
  getLetterById(id: string) {
    return this._textEngine?.letter(this, id);
  }

  // TODO: Subdocs. This is not implemented yet
  // getTopLevelDoc() {
  //   let current: Doc = this;
  //   while (current._parentDoc) current = current._parentDoc;
  //   return current;
  // }

  // For simplicity, we will not allow spreading of nodeDefinitions like in
  // `is` method. Users should probably create their own wrappers instead.
  createNode<T extends NodeDefinition>(nodeDefinition: T): DocNode<T> {
    const type = nodeDefinition.type;
    if (!this._nodeDefs.has(nodeDefinition)) {
      throw new Error(
        `You attempted to create a node of type '${type}' with a node definition that was not registered.`,
      );
    }
    // @ts-expect-error - private constructor
    const node = new DocNode(this, type) as DocNode<T>;
    return node;
  }

  /**
   * The document's own object of `node` (see `_current`). Throws if it is not
   * in the document: a deleted node still names the parent and siblings it
   * had, and a change next to them would break the tree.
   */
  private _live(node: DocNode) {
    const id = node["_id"];
    // Not one of another replica, which has the same ids.
    const live =
      id === undefined || node.doc !== this ? undefined : this._nodeMap.get(id);
    if (!live) throw new Error("This node is not in the document");
    return live;
  }

  /** Internal utility used for all the high level insert methods. */
  private _insertRange(
    target: DocNode,
    position: "append" | "prepend" | "before" | "after",
    nodes: DocNode[],
  ) {
    if (nodes.length === 0) return;
    withTransaction(this, () => {
      if (
        (position === "before" || position === "after") &&
        target === this.root
      )
        throw new Error("Root node cannot have siblings");
      // One pass per node and its descendants: inserting many nodes at once
      // (pasting, importing) costs the same per node as inserting one.
      for (const node of nodes) this._checkInsertable(node);
      // A node that is not in the document can be inside one of the nodes.
      if (!target["_isAttached"]())
        for (let node: DocNode | undefined = target; node; node = node.parent)
          if (nodes.includes(node))
            throw new Error("A node cannot be inserted inside itself");
      // A node in a node that is not in the document (a new or a deleted one)
      // leaves it, as with the DOM's `appendChild`. A deleted node still
      // names the parent and siblings it had: it is no longer among them.
      for (const node of nodes) {
        const { parent, prev } = node;
        if (
          parent &&
          !parent["_isAttached"]() &&
          (prev ? prev.next : parent.first) === node
        )
          detachRange(node, node);
      }
      // Next to a node of the document, or in one: its own object. Nodes
      // that are not in it (new or deleted) can still be filled.
      const isBeside = position === "before" || position === "after";
      if (
        target["_isAttached"]() ||
        (isBeside && target.parent?.["_isAttached"]())
      )
        target = this._live(target);
      switch (position) {
        case "append": {
          const attached = target["_isAttached"]();
          if (attached) this._mode.insert(this, nodes, target, undefined);
          let current = target.last;
          for (const node of nodes) {
            node["_attachNode"](target, current, undefined, attached);
            if (current) current["_set"]("next", node);
            else target["_set"]("first", node);
            current = node;
          }
          target["_set"]("last", current);
          break;
        }
        case "prepend": {
          this._crdt?.after(target, true);
          if (target.first) this._insertRange(target.first, "before", nodes);
          else this._insertRange(target, "append", nodes);
          break;
        }
        case "before": {
          const parent = target.parent!;
          const attached = parent["_isAttached"]();
          if (attached) this._mode.insert(this, nodes, parent, target);
          let current = target;
          for (let i = nodes.length - 1; i >= 0; i--) {
            const node = nodes[i]!;
            node["_attachNode"](parent, current.prev, current, attached);
            if (current.prev) current.prev["_set"]("next", node);
            current["_set"]("prev", node);
            current = node;
          }
          if (parent.first === target) parent["_set"]("first", nodes[0]);
          break;
        }
        case "after": {
          this._crdt?.after(target, false);
          if (target.next) this._insertRange(target.next, "before", nodes);
          else this._insertRange(target.parent!, "append", nodes);
          break;
        }
      }
    });
  }

  /** Throws unless `node` and its descendants can be inserted in this document. */
  private _checkInsertable(node: DocNode) {
    if (this !== node.doc) throw new Error("Node is from a different doc");
    if (node["_isAttached"]())
      // TODO: replace node.id with ${JSON.stringify(this.toJSON())). But for that,
      // I should probably setState in onApplyOperations, otherwise the state will not appear yet.
      throw new Error(
        `Node '${node.id}' cannot be inserted because it already exists in the doc.`,
      );
    if (node.type === this.root.type)
      throw new Error("You cannot insert nodes of type 'root'");
    for (let child = node.first; child; child = child.next)
      this._checkInsertable(child);
  }

  /**
   * Registers a callback to be executed during the **change** phase of a transaction.
   *
   * The change phase occurs **after all updates and normalization** have been applied,
   * when the transaction is committed.
   *
   * - **Mutating the document is not allowed** during this phase. Attempts to do so will throw an error.
   * - Multiple change listeners can be registered.
   *
   * This is the ideal place to react to changes, such as updating a UI, storing the document, or storing the
   * operations of a transaction in a database.
   *
   * @param callback - Function called with a `ChangeEvent` object containing:
   *   - `operations`: operations applied in the transaction
   *   - `inverseOperations`: operations for undo
   *   - `diff`: summary of inserted, deleted, and moved nodes
   * @returns A function to unregister the listener.
   *
   * @example
   * ```ts
   * const offChange = doc.onChange((ev) => {
   *   console.log("Transaction committed:", ev.diff);
   * });
   * // later
   * offChange();
   * ```
   *
   * @throws If the document is **not** in the `idle` stage at the time of registration.
   */
  onChange = (callback: (ev: ChangeEvent) => void) => {
    if (
      this._lifeCycleStage !== "idle" &&
      this._lifeCycleStage !== "init" &&
      this._lifeCycleStage !== "update"
    )
      throw new Error(
        `You can't register a change event listener during the ${this._lifeCycleStage} stage`,
      );
    this._changeListeners.add(callback);
    return () => {
      this._changeListeners.delete(callback);
    };
  };

  /**
   * Registers a callback to be executed during the document's normalization phase.
   *
   * Lifecycle: `Idle -> Update -> Normalize -> Change`
   *
   * The normalize phase is the last chance to **mutate the document** to ensure
   * its consistency and validity.
   *
   * - Multiple normalize callbacks can be registered.
   * - Normalize callbacks are executed only once per transaction,
   * so it is recommended that they be idempotent (i.e. repeating them won't
   * cause the document to change).
   *
   * In strict mode, normalize callbacks are executed twice, but an error is thrown
   * if the callback mutates the document on the second pass.
   *
   * @param callback - Function called with an object containing the `diff` of the transaction.
   *
   * Unlike the change event, the normalize event can only be invoked during
   * the register of an Extension, and it cannot be unregistered.
   *
   * @example
   * ```ts
   * const MyExtension: Extension = {
   *   register: (doc) => {
   *     doc.onNormalize(({ diff }) => {
   *       // Ensure root has at least one child
   *       if (!doc.root.first) {
   *         doc.root.append(doc.createNode(MyNodeDef));
   *       }
   *     });
   *   },
   * };
   * ```
   *
   * @throws
   * - If strict mode is enabled and the callback mutates the document on the second pass.
   * - If onNormalize is invoked outside the register of an Extension.
   *
   * An error in the callback rolls back the transaction, as `abort` does, and
   * is thrown again: in the load of `fromJSON`, by `fromJSON`.
   */
  onNormalize(callback: (ev: { diff: Diff }) => void) {
    if (this._lifeCycleStage !== "init")
      throw new Error(
        "You can't register a normalize event listener outside the register callback of an Extension",
      );
    this._normalizeListeners.add(callback);
  }

  applyOperations(operations: ops.Operations, flags?: TransactionFlags) {
    if (this._crdt) return this._crdt.apply(operations, flags);
    this._applyDraft(this._mode.decode(operations), flags);
  }

  /** `applyOperations` of operations as this document records them. */
  private _applyDraft(operations: ops.DocDraft, flags?: TransactionFlags) {
    const hasOperations = operations[0].length > 0 || operations[1].size > 0;
    if (!hasOperations) {
      if (
        this._lifeCycleStage === "change" ||
        this._lifeCycleStage === "disposed"
      )
        throw new Error(
          `You can't trigger an update inside a ${this._lifeCycleStage} stage`,
        );
      if (this._lifeCycleStage === "normalize2") {
        throw new Error(
          "Strict mode has caught an error: normalize listeners are not idempotent. I.e, they should not mutate the document on the second pass.",
        );
      }
      return;
    }
    if (this._lifeCycleStage === "update") this.forceCommit();
    let didApplyOperations = false;
    if (flags) this._transactionFlags = flags;
    withTransaction(
      this,
      () => {
        ops.onApplyOperations(this, operations);
        didApplyOperations = true;
      },
      true,
    );
    if (didApplyOperations && this._lifeCycleStage === "update") {
      this.forceCommit();
    }
  }

  /**
   * Terminates the transaction early and synchronously, triggering events.
   * Using forceCommit is uncommon and can hurt your app's performance.
   */
  forceCommit(): void;
  forceCommit(callback: () => void, flags: TransactionFlags): void;
  forceCommit(callback?: () => void, flags: TransactionFlags = {}): void {
    if (this._isForceCommitCallback) {
      throw new Error(
        "You can't call forceCommit inside a forceCommit callback",
      );
    }
    this._forceCommit();
    if (!callback) return;
    this._transactionFlags = flags;
    this._isForceCommitCallback = true;
    try {
      withTransaction(this, callback);
      if (this._lifeCycleStage === "update") this._forceCommit();
      else this._transactionFlags = {};
    } finally {
      this._isForceCommitCallback = false;
    }
  }

  private _forceCommit(ignoreEmptyDiff = false) {
    if (this._lifeCycleStage === "change")
      throw new Error("You can't trigger an update inside a change event");
    if (this._unrecordedLoad) {
      if (this._normalizeListeners.size > 0 || this._changeListeners.size > 0)
        this._recordLoad();
      else this._unrecordedLoad = false;
    }
    // End update stage before normalization
    this._lifeCycleStage = "idle";
    ops.maybeTriggerListeners(this, ignoreEmptyDiff);
    this._reset();
  }

  /** Clears what the transaction recorded, to start the next one. */
  private _reset() {
    this._operations = [[], new Map()];
    this._inverseOperations = [[], new Map()];
    this._transactionFlags = {};
    this._textChanges = undefined;
    this._movedInto = undefined;
    this._deletedNew = undefined;
    this._reinserted = undefined;
    this._crdt?.reset();
    this._diff = {
      deleted: new Map(),
      inserted: new Set(),
      moved: new Set(),
      updated: new Set(),
    };
    this._lifeCycleStage = "idle";
  }

  /**
   * Aborts the current transaction and rolls back all changes.
   */
  abort() {
    // A copy, in the order that undoes them (see `maybeTriggerListeners`):
    // applying them records new inverses, which must not change what it reads.
    const [ordered, patch] = this._inverseOperations;
    const inverseOps: ops.DocDraft = [
      ordered.slice().reverse(),
      new Map(patch),
    ];
    withTransaction(
      this,
      () => {
        if (this._crdt) this._crdt.abort(inverseOps);
        else ops.onApplyOperations(this, inverseOps);
      },
      true,
    );
    this._reset();
  }

  /**
   * This method unregisters all event listeners so the instance can be garbage-collected.
   *
   * After calling this method, the document can no longer be modified.
   */
  dispose() {
    if (this._lifeCycleStage !== "idle")
      throw new Error(
        `You can't dispose a document during the ${this._lifeCycleStage} stage`,
      );
    this._changeListeners.clear();
    this._normalizeListeners.clear();
    this._lifeCycleStage = "disposed";
  }

  /**
   * The document as plain JSON (see `JsonDoc`), to store it or send it.
   *
   * State values are not copied: the result shares them with the document,
   * so do not change them in place. Use `set` to change a value.
   */
  toJSON(options?: { unsafe?: boolean }): JsonDoc {
    if (
      !options?.unsafe &&
      this._lifeCycleStage !== "idle" &&
      this._lifeCycleStage !== "change"
    ) {
      throw new Error(
        [
          "Cannot serialize a document during an active transaction.",
          "Its state may still change or be rolled back, so the output",
          "is not reliable for persistence. Prefer calling toJSON when",
          "the document is idle or in a change stage. Alternatively, use",
          "`toJSON({ unsafe: true })` for debugging.",
        ].join(" "),
      );
    }
    return this._writeJson();
  }

  /**
   * The stored document: the root, then the other nodes in preorder as
   * columns (see `JsonDoc`): the type of each, how many children it has, the
   * masks of its state keys (see `writeValues`), the values of those keys,
   * and its id (see `IdsWriter`). Columns of numbers are text (see
   * `writeColumn`). In `values`, a run of places of the integer column is one
   * negative number: `[0, 0, 0]` is `[-3]`. The test "a stored document of
   * 4 nodes, column by column" shows one whole.
   *
   * It is written in one pass, like the encoders of lib0 (Yjs): the runs are
   * decided as the nodes come, without looking ahead.
   */
  private _writeJson(): JsonDoc {
    const root = this.root;
    const values: Json[] = [];
    const storedNames = this._storedNames();
    const rootType = this._storedType(root.type, storedNames);
    const rootMasks: number[] = [];
    const ids = new IdsWriter(this._nodeIds);
    const letters = this._textEngine?.lettersWriter((session) =>
      ids.index(session),
    );
    writeValues(root, rootType, values, rootMasks, letters);
    const rootState: Record<string, Json> = {};
    let at = 0;
    for (let c = 0; c < rootMasks.length; c++)
      for (
        let k = c * MASK_BITS, mask = rootMasks[c]!;
        mask > 0;
        k++, mask >>>= 1
      )
        if ((mask & 1) === 1) rootState[rootType.keys[k]!] = values[at++]!;
    // The letters of a text of the root are in a column of the long form.
    if (!root.first && !letters?.runs.length && !this._crdt?.stores())
      return [root.type, rootState];
    values.length = 0;
    const ints: Ints = { list: [], bits: 0 };
    const types: StoredType[] = [];
    const typeIndexes = new Map<string, number>();
    const typeColumn: number[] = [];
    const children: number[] = [0];
    const states: number[] = [];
    let lastTypeName = "";
    let lastType = rootType;
    let lastTypeIndex = 0;
    // A walk along the links, not a recursive closure: V8 can keep the
    // context of a closure it optimized, and with it the last document
    // written. `open` has the slot in `children` of each parent left open.
    const open = [0];
    let node: DocNode | undefined = root.first;
    while (node) {
      const at = open[open.length - 1]!;
      children[at] = children[at]! + 1;
      ids.write(node);
      const typeName = node.type;
      if (typeName !== lastTypeName) {
        let index = typeIndexes.get(typeName);
        if (index === undefined) {
          index = types.length;
          types.push(this._storedType(typeName, storedNames));
          typeIndexes.set(typeName, index);
        }
        lastTypeName = typeName;
        lastType = types[index]!;
        lastTypeIndex = index;
      }
      typeColumn.push(lastTypeIndex);
      states.push(
        writeMask(node, lastType, values, 0, lastType.firstEnd, ints, letters),
      );
      for (let k = MASK_BITS; k < lastType.keys.length; k += MASK_BITS)
        states.push(
          writeMask(
            node,
            lastType,
            values,
            k,
            Math.min(k + MASK_BITS, lastType.keys.length),
            ints,
            letters,
          ),
        );
      children.push(0);
      if (node.first) {
        open.push(children.length - 1);
        node = node.first;
        continue;
      }
      while (node !== root && !node.next) {
        node = node.parent!;
        open.pop();
      }
      node = node === root ? undefined : node.next;
    }
    ids.flush();
    const end = this._crdt?.write(letters, ids);
    const json: JsonDoc = [
      root.type,
      rootState,
      types.map((type) => [type.name, ...type.keys]),
      writeColumn(typeColumn),
      writeColumn(children),
      writeColumn(states),
      ints.list.length > 0 ? joinPlaces(values) : values,
      writeSessions(ids.sessions),
      ids.text(),
    ];
    const custom = ids.custom;
    const letterRuns = letters?.runs ?? [];
    // Empty integer and custom id columns before `letters`, if it is there.
    if (ints.list.length > 0) json.push(writeInts(ints.list, ints.bits));
    else if (custom.length > 0 || letterRuns.length > 0) json.push("");
    if (custom.length > 0 || letterRuns.length > 0) json.push(custom);
    if (letterRuns.length > 0) json.push(writeIdColumns(letterRuns));
    end?.(json);
    return json;
  }

  /**
   * A registered type as stored documents write it: its state keys in order,
   * then the names of its `additionalState` that its nodes store (see
   * `_storedNames`), in alphabetical order. Replicas with the same nodes
   * write the same keys, whatever order their names came in, and a name no
   * node has any more is not written.
   */
  private _storedType(
    name: string,
    storedNames: Map<string, Set<string>>,
  ): StoredType {
    const definition = this._resolvedNodeDefs.get(name)!;
    const names: string[] = [];
    for (const key of storedNames.get(name) ?? []) names.push(key);
    const keys = Object.keys(definition.state).concat(names.sort());
    const textKeys = definition.textKeys;
    return {
      name,
      keys,
      texts: textKeys && keys.map((key) => textKeys.includes(key)),
      definitions: keys.map((key) => ops.definitionOf(definition, key)!),
      defaults: keys.map((key) => ops.defaultJsonOf(definition, key)!),
      firstEnd: Math.min(keys.length, MASK_BITS),
    };
  }

  /**
   * The names of `additionalState` that the nodes store (not at the
   * default), by type. `known` has the declared keys of a type and the names
   * already found, which are not checked again. Empty when no type has
   * `additionalState`, without a walk.
   */
  private _storedNames() {
    const stored = new Map<string, Set<string>>();
    const definitions = this._resolvedNodeDefs;
    let additional = false;
    for (const definition of definitions.values())
      if (definition.additional) additional = true;
    if (!additional) return stored;
    const knownOf = new Map<string, Set<string>>();
    let lastType = "";
    let stores: AdditionalState["stores"] | undefined;
    let known = new Set<string>();
    let names = known;
    const root = this.root;
    let node: DocNode | undefined = root;
    while (node) {
      const type = node.type;
      if (type !== lastType) {
        lastType = type;
        const definition = definitions.get(type)!;
        stores = definition.additional?.stores;
        known = knownOf.get(type) ?? new Set(Object.keys(definition.state));
        knownOf.set(type, known);
        names = stored.get(type) ?? new Set<string>();
        stored.set(type, names);
      }
      if (stores) {
        const state: Record<string, unknown> = node["_state"];
        for (const key in state)
          if (!known.has(key) && stores(key, state[key])) {
            known.add(key);
            names.add(key);
          }
      }
      if (node.first) {
        node = node.first;
        continue;
      }
      while (node !== root && !node.next) node = node.parent!;
      node = node === root ? undefined : node.next;
    }
    return stored;
  }

  // NOTE: Maybe someday, if I find it necessary, I can make a non-static method.
  // For safety, I think I would make the strategy a required property. E.g.:
  // doc.fromJSON({jsonDoc, strategy: "overwrite" | "merge"});
  // What should happen to the listeners in this case? Should be configurable?
  // EDIT: I haven't needed it. It's super unsafe and dangerous. Best not to.
  /**
   * Creates a new doc from the given JSON.
   *
   * The import is a transaction that inserts the stored nodes, and it commits
   * before `fromJSON` returns: the normalize and change listeners that
   * extensions register see them. That record is made only when one of them
   * will use it (see `_recordLoad`). Updates made right afterward are a
   * transaction of their own, which skips undo if it starts in the same
   * microtask, as after `new Doc`.
   *
   * State values are not copied: the document keeps the values of `jsonDoc`
   * (each through its definition's `fromJSON`), so do not change them in
   * place afterwards.
   *
   * `config.id` is required: a stored document does not have its id (see
   * `JsonDoc`), and the ids of its nodes are read from it.
   */
  static fromJSON(config: DocConfig & { id: string }, jsonDoc: JsonDoc): Doc {
    const doc = new Doc(config);
    withTransaction(doc, () => doc._readJson(jsonDoc));
    // The load is a transaction of its own: an edit after it is never one
    // with it, where a delete of a loaded node would leave no operation and
    // the other replicas would keep the node. What changes the document in
    // the same microtask still skips undo, as after `new Doc`.
    doc.forceCommit();
    doc._transactionFlags = { skipUndo: true };
    return doc;
  }

  /**
   * Builds the stored nodes of `json` (see `JsonDoc`) into this document. It
   * does not record them as inserts yet: `_recordLoad` does, if someone will
   * use the record.
   *
   * The new root and node map replace the document's only at the end, so a
   * load that throws halfway leaves the document as it was.
   */
  private _readJson(json: JsonDoc) {
    const id = this.root.id;
    const [rootType, rootState] = json;
    const root = this._storedNode(id, rootType, -1, 0);
    const nodes = json.length === 2 ? undefined : json;
    // `crdt()` always writes this column, which `ordered()` would lose.
    if (!this._crdt && nodes?.[13] !== undefined)
      throw new Error(
        "A stored document of crdt() does not load in ordered(): every copy of a document must use the same mode.",
      );
    const sessions = nodes ? readStoredSessions(nodes[7]) : [];
    // The index in `NodeIds` of each stored session.
    const nodeIds = this._nodeIds;
    nodeIds?.avoid(sessions);
    const sessionIndexes = sessions.map(
      (session) => nodeIds?.register(session) ?? -1,
    );
    const letters = this._textEngine?.lettersReader(
      nodes?.[11],
      sessionIndexes,
      nodes?.[12],
    );
    const rootDefinition = this._resolvedNodeDefs.get(rootType)!;
    for (const key in rootState)
      root["_values"]()[key] = storedValue(
        this._storedStateDefinition(rootDefinition, key).fromJSON(
          rootState[key],
        ),
        root,
        key,
        rootDefinition.textKeys,
        letters,
      );
    const map = new Map([[id, root]]);
    if (nodes)
      this._readNodes(nodes, root, map, sessions, sessionIndexes, letters);
    letters?.end();
    // @ts-expect-error - read-only property
    this.root = root;
    this._nodeMap = map;
    this._crdt?.read(nodes?.[13], sessionIndexes, letters);
    // Columns without nodes (not what `toJSON` writes) insert nothing.
    this._unrecordedLoad = root.first !== undefined;
  }

  /**
   * Builds the nodes below `root` of a stored document into `map`.
   * `sessions` are the stored sessions, and `sessionIndexes` the index in
   * `NodeIds` of each.
   */
  private _readNodes(
    json: Exclude<JsonDoc, { length: 2 }>,
    root: DocNode,
    map: Map<string, DocNode>,
    sessions: string[],
    sessionIndexes: number[],
    letters: LettersReader | undefined,
  ) {
    const [rootType, , storedTypes, , , , values, , idColumns] = json;
    // Each column is read up to the numbers its nodes need, so a stored
    // document cannot ask for more than `MAX_STORED_NODES`.
    const typeColumn = readColumn(json[3], MAX_STORED_NODES);
    const [, , , , , , , , , intColumn, custom = []] = json;
    const ints =
      intColumn === undefined || intColumn === ""
        ? undefined
        : readInts(intColumn);
    const count = typeColumn.length;
    const children = readColumn(json[4], count + 1);
    if (children.length !== count + 1)
      throw new Error(
        "Invalid stored document: its columns do not have matching lengths.",
      );
    const types = storedTypes.map(([name, ...keys]) => {
      if (name === rootType)
        throw new Error("You cannot insert nodes of type 'root'");
      const definition = this._resolvedNodeDefs.get(name);
      if (!definition)
        throw new Error(
          `Attempted to create a node of type '${name}' that was not registered.`,
        );
      return { name, definition, keys };
    });
    // A node takes one mask per `MASK_BITS` keys of its type.
    let masksPerNode = 1;
    for (const { keys } of types)
      masksPerNode = Math.max(masksPerNode, Math.ceil(keys.length / MASK_BITS));
    const states = readColumn(json[5], count * masksPerNode);
    const nodeIds = this._nodeIds;
    const {
      sessions: runSessions,
      clocks: runClocks,
      lengths: runLengths,
    } = readIds(idColumns, count);
    if (!Array.isArray(custom))
      throw new Error(
        "Invalid stored document: it has an id that is not valid.",
      );
    // The clock that follows the last one read of each stored session.
    const nextClocks = sessions.map(() => 0);
    let run = 0;
    let customAt = 0;
    let valueAt = 0;
    /** How many more places of the integer column the last value holds. */
    let places = 0;
    let maskAt = 0;
    let intAt = 0;
    let runPrefix = "";
    let runSession = 0;
    let runClock = 0;
    let runLeft = 0;
    let runStep = 1;
    let index = 0;
    // A loop with a stack of the parents left open, not a recursive closure:
    // V8 can keep the context of a closure it optimized, and with it every
    // array of the load.
    const open: [DocNode, number, DocNode | undefined][] = [];
    let parent = root;
    let left = children[0]!;
    let prev: DocNode | undefined;
    for (;;) {
      if (left === 0) {
        parent["_set"]("last", prev);
        const frame = open.pop();
        if (!frame) break;
        [parent, left, prev] = frame;
        continue;
      }
      left--;
      if (index === count)
        throw new Error(
          "Invalid stored document: it counts more children than it has nodes.",
        );
      let nodeId: string;
      let session = -1;
      let clock = 0;
      if (runLeft === 0) {
        if (run === runLengths.length)
          throw new Error(
            "Invalid stored document: it has fewer ids than nodes.",
          );
        const length = runLengths[run]!;
        if (length === 0) {
          // An id written as it is (see `IdsWriter`).
          if (customAt === custom.length)
            throw new Error(
              "Invalid stored document: it has fewer ids than nodes.",
            );
          const entry: unknown = custom[customAt++];
          if (typeof entry !== "string")
            throw new Error(
              "Invalid stored document: it has an id that is not valid.",
            );
          nodeId = entry;
          if (nodeIds) {
            session = nodeIds.split(entry);
            clock = nodeIds.splitClock;
          }
        } else {
          runSession += runSessions[run]!;
          if (!(runSession in sessions))
            throw new Error(
              "Invalid stored document: it has an id run that is not valid.",
            );
          runPrefix = `${sessions[runSession]}.`;
          runClock = nextClocks[runSession]! + runClocks[run]!;
          runStep = length < 0 ? -1 : 1;
          runLeft = length * runStep;
          const lastClock = runClock + runStep * (runLeft - 1);
          // Both ends, before any id is written: a run going down starts
          // at its largest clock.
          if (
            runClock < 0 ||
            lastClock < 0 ||
            runClock > MAX_CLOCK ||
            lastClock > MAX_CLOCK
          )
            throw new Error(
              "Invalid stored document: it has an id run that is not valid.",
            );
          nextClocks[runSession] = lastClock + 1;
        }
        run++;
      }
      if (runLeft > 0) {
        session = sessionIndexes[runSession]!;
        clock = runClock;
        nodeId = runPrefix + numberToBase64(clock);
        runClock += runStep;
        runLeft--;
      }
      if (!this._compactIds) this._validateNodeId(nodeId!);
      if (map.has(nodeId!))
        throw new Error(
          `Node '${nodeId!}' cannot be inserted because it already exists in the doc.`,
        );
      const type = types[typeColumn[index]!];
      if (!type)
        throw new Error(
          `Invalid stored document: node '${nodeId!}' has type ${typeColumn[index]}, which is not in its types.`,
        );
      // @ts-expect-error - private constructor
      const node = new DocNode(
        this,
        type.name,
        nodeId!,
        session,
        clock,
      ) as DocNode;
      index++;
      const keyCount = type.keys.length;
      const textKeys = type.definition.textKeys;
      for (let base = 0; ; base += MASK_BITS) {
        if (maskAt === states.length)
          throw new Error(
            "Invalid stored document: it has fewer masks than its nodes need.",
          );
        let mask = states[maskAt++]!;
        if (mask !== 0) {
          if (mask >= 2 ** Math.min(MASK_BITS, keyCount - base))
            throw new Error(
              `Invalid stored document: node '${nodeId!}' has a mask that is not valid.`,
            );
          const state = node["_values"]();
          for (let k = base; mask > 0; k++, mask >>>= 1) {
            if ((mask & 1) === 0) continue;
            const key = type.keys[k]!;
            let json: Json | undefined;
            if (places === 0) {
              if (valueAt === values.length)
                throw new Error(
                  "Invalid stored document: it has fewer values than its masks say.",
                );
              json = values[valueAt++];
              // `0` holds the place of the next value of the integer column,
              // and `-n` of the next n (see `_writeJson`).
              if (
                ints &&
                typeof json === "number" &&
                json <= 0 &&
                (json | 0) === json
              )
                places = json === 0 ? 1 : -json;
            }
            if (places > 0) {
              places--;
              if (intAt === ints!.length)
                throw new Error(
                  "Invalid stored document: it has fewer integers than its values say.",
                );
              json = ints![intAt++]!;
            }
            state[key] = storedValue(
              this._storedStateDefinition(type.definition, key).fromJSON(json),
              node,
              key,
              textKeys,
              letters,
            );
          }
        }
        if (base + MASK_BITS >= keyCount) break;
      }
      map.set(nodeId!, node);
      node["_set"]("parent", parent);
      if (prev) {
        node["_set"]("prev", prev);
        prev["_set"]("next", node);
      } else parent["_set"]("first", node);
      prev = node;
      const grandchildren = children[index]!;
      if (grandchildren > 0) {
        open.push([parent, left, prev]);
        parent = node;
        left = grandchildren;
        prev = undefined;
      }
    }
    if (index !== count)
      throw new Error(
        "Invalid stored document: it has nodes that no parent counts.",
      );
    if (
      run !== runLengths.length ||
      runLeft !== 0 ||
      customAt !== custom.length
    )
      throw new Error("Invalid stored document: it has more ids than nodes.");
    if (valueAt !== values.length || places !== 0)
      throw new Error(
        "Invalid stored document: it has more values than its masks say.",
      );
    if (maskAt !== states.length)
      throw new Error(
        "Invalid stored document: it has more masks than its nodes need.",
      );
    if (ints && intAt !== ints.length)
      throw new Error(
        "Invalid stored document: it has more integers than its values say.",
      );
    nodeIds?.forgetIndexes();
  }

  /**
   * Records the nodes `fromJSON` loaded as inserts: what `ModeEngine.insert`
   * records when a tree is appended to the root (an insert per list of
   * children, in the order a walk finds them, their state, `diff.inserted`
   * and the inverse delete). Like Yjs, which builds its update only when
   * someone listens (`Transaction.js`), it runs only when someone may use
   * it: when the load's transaction commits, in `fromJSON`, with normalize
   * or change listeners (the undo manager is not one: it ignores a load,
   * which skips undo).
   */
  protected _recordLoad() {
    this._unrecordedLoad = false;
    const root = this.root;
    const inserts = this._operations[0];
    const patch = this._operations[1];
    const inserted = this._diff.inserted;
    // A walk along the links, as in `_writeJson`.
    let node: DocNode | undefined = root;
    while (node) {
      if (node !== root) {
        inserted.add(node.id);
        if (node["_state"] !== NO_STATE) {
          const state = node["_stateJson"](false);
          if (!isObjectEmpty(state)) patch.set(node.id, state);
          const textKeys = this._resolvedNodeDefs.get(node.type)!.textKeys;
          if (textKeys) this._textEngine!.attach(node, textKeys, inserts);
        }
      }
      if (node.first) {
        const list: [string, string][] = [];
        for (
          let child: DocNode | undefined = node.first;
          child;
          child = child.next
        )
          list.push([child.id, child.type]);
        inserts.push([0, list, node === root ? 0 : node.id, 0, 0]);
        node = node.first;
        continue;
      }
      while (node !== root && !node.next) node = node.parent!;
      node = node === root ? undefined : node.next;
    }
    const { first, last } = root;
    this._inverseOperations[0].push([
      1,
      first!.id,
      last !== first ? last!.id : 0,
    ]);
    this._crdt?.recorded();
  }

  /**
   * The definition of a stored state, which must be registered: a declared
   * key, or a name of the type's `additionalState`, which the document then
   * has used.
   */
  private _storedStateDefinition(
    definition: ResolvedNodeDefinition,
    key: string,
  ) {
    if (Object.hasOwn(definition.state, key)) return definition.state[key]!;
    const additional = definition.additional;
    if (!additional)
      throw new Error(
        `Attempted to create a node of type '${definition.type}' with a state that is not registered: ${key}`,
      );
    ownKey(key);
    return additional.definition;
  }

  /**
   * Throws if `id` is not valid for the document's generator. Only for a
   * generator with `allNodes`: `NodeIds` reads the others.
   */
  private _validateNodeId(id: string) {
    if (!this._idGen.validate(ownId(id)))
      throw new Error(`Invalid node id: ${id}.`);
  }

  /** A node of a stored document or of an operation, without state yet. */
  private _storedNode(
    id: string,
    type: string,
    session: number,
    clock: number,
  ) {
    if (!this._resolvedNodeDefs.has(type))
      throw new Error(
        `Attempted to create a node of type '${type}' that was not registered.`,
      );
    // @ts-expect-error - private constructor
    return new DocNode(this, type, id, session, clock) as DocNode;
  }
}

/**
 * Writes the ids of a stored document as runs, in one pass like the encoders
 * of lib0 (Yjs): a run is decided as the nodes come, without looking ahead.
 *
 * `sessions` has each session once, in the order the nodes first use it.
 * The ids are runs of nodes of one session with consecutive clocks, up or
 * down, in three columns (see `writeIdColumns`), one number of each per
 * run:
 *
 * - its session, minus the previous run's (0 before the first run);
 * - its first clock, minus the clock that follows the last one written of
 *   its session (0 before any);
 * - its length, negative if it goes down.
 *
 * The columns `[0, 0]`, `[0, 2]` and `[2, 1]` are clocks 0 and 1, then
 * clock 4 of the same session (2 after the 2 that follows clock 1). A run
 * of length 0 is the
 * next id of `custom`: an id of a custom generator, written as it is.
 */
class IdsWriter {
  readonly sessions: string[] = [];
  readonly custom: string[] = [];
  /** The three numbers of each run, one run after the other. */
  private readonly _runs: number[] = [];
  /**
   * The index in `sessions` of each session of `NodeIds`, and the clock that
   * follows the last one written of each session.
   */
  private readonly _indexes: number[] = [];
  private readonly _nextClocks: number[] = [];
  private _lastSession = 0;
  /** The run being written: its session, first and last clock, length, step. */
  private _session = -1;
  private _start = 0;
  private _last = 0;
  private _count = 0;
  private _step = 1;

  constructor(private readonly _nodeIds: NodeIds | undefined) {}

  write(node: DocNode) {
    const session = node["_session"];
    if (session < 0) {
      this.flush();
      this.custom.push(node.id);
      this._runs.push(0, 0, 0);
      return;
    }
    const clock = node["_clock"];
    if (session === this._session && this._count > 0) {
      const last = this._last;
      if (this._count === 1 && (clock === last + 1 || clock === last - 1))
        this._step = clock - last;
      if (clock === last + this._step) {
        this._count++;
        this._last = clock;
        return;
      }
    }
    this.flush();
    this._session = session;
    this._start = this._last = clock;
    this._count = 1;
    this._step = 1;
  }

  /**
   * The index in `sessions` of a session of `NodeIds`, which `sessions` gets
   * if it is new. Texts use it too, for the `letters` column.
   */
  index(session: number) {
    let index = this._indexes[session];
    if (index === undefined) {
      index = this._indexes[session] = this.sessions.length;
      this.sessions.push(this._nodeIds!.session(session));
      this._nextClocks.push(0);
    }
    return index;
  }

  flush() {
    if (this._count === 0) return;
    const index = this.index(this._session);
    this._runs.push(
      index - this._lastSession,
      this._start - this._nextClocks[index]!,
      this._count * this._step,
    );
    this._lastSession = index;
    this._nextClocks[index] = this._last + 1;
    this._count = 0;
  }

  /** The three columns, in one string with a comma between them. */
  text() {
    const runs = this._runs;
    return writeIdColumns(runs);
  }
}

/** A type as `Doc.toJSON` writes it (see `Doc._storedType`). */
type StoredType = {
  name: string;
  keys: string[];
  definitions: StateDefinition[];
  defaults: Json[];
  /** Whether each key is a text, if the type has texts. */
  texts: boolean[] | undefined;
  /** The end of the keys of its first mask. */
  firstEnd: number;
};

/**
 * The bits of one mask: a node's keys take one mask per `MASK_BITS` of its
 * type's keys (at least one), so a type has no limit of keys. 30 bits keep
 * every mask a small integer of V8, which bit operations handle fastest.
 */
const MASK_BITS = 30;

/** The integers of the integer column, and the bits they need (see `writeInts`). */
type Ints = { list: number[]; bits: number };

/** What writes the `letters` column (see `TextEngine.lettersWriter`). */
type LettersWriter = ReturnType<TextEngine["lettersWriter"]>;

/** What reads the `letters` column (see `TextEngine.lettersReader`). */
type LettersReader = ReturnType<TextEngine["lettersReader"]>;

/**
 * A value of a stored document as the node keeps it. The value is the stored
 * document's, not a copy: frozen, like a value set with `set`. A text gets
 * the ids of its letters from `letters`.
 */
function storedValue(
  value: unknown,
  node: DocNode,
  key: string,
  textKeys: string[] | undefined,
  letters: LettersReader | undefined,
) {
  if (
    letters &&
    typeof value === "string" &&
    (value !== "" || letters.empty) &&
    textKeys?.includes(key)
  )
    return letters.read(node, key, value);
  return freezeInDev(value);
}

/**
 * Pushes to `values` the node's state values that are not the default, as
 * plain JSON, and to `masks` the masks of their keys: bit `k` of mask `c`
 * stands for `type.keys[c * MASK_BITS + k]`. With `ints`, 32-bit integers go
 * to `ints` instead, and `values` holds `0`. With `letters`, a text that is
 * not empty writes the ids of its letters there too.
 */
function writeValues(
  node: DocNode,
  type: StoredType,
  values: Json[],
  masks: number[],
  letters: LettersWriter | undefined,
) {
  masks.push(
    writeMask(node, type, values, 0, type.firstEnd, undefined, letters),
  );
  for (let k = MASK_BITS; k < type.keys.length; k += MASK_BITS)
    masks.push(
      writeMask(
        node,
        type,
        values,
        k,
        Math.min(k + MASK_BITS, type.keys.length),
        undefined,
        letters,
      ),
    );
}

/** The mask of the keys `from` up to `to` (see `writeValues`). */
function writeMask(
  node: DocNode,
  type: StoredType,
  values: Json[],
  from: number,
  to: number,
  ints?: Ints,
  letters?: LettersWriter,
) {
  const state: Record<string, unknown> = node["_state"];
  if (state === NO_STATE) return 0;
  let mask = 0;
  let bit = 1;
  const { keys, definitions, defaults } = type;
  for (let k = from; k < to; k++, bit <<= 1) {
    const key = keys[k]!;
    if (!(key in state)) continue;
    const json = ops.stateValueToJson(
      type.name,
      key,
      definitions[k],
      state[key],
    );
    const fallback = defaults[k];
    // Most values are primitives: compared without a call.
    if (json === fallback && !letters?.keeps?.(state[key])) continue;
    if (typeof json === "object" && equalJson(json, fallback)) continue;
    if (ints && typeof json === "number" && (json | 0) === json) {
      values.push(0);
      ints.list.push(json);
      ints.bits |= json ^ (json >> 31);
    } else values.push(json);
    mask += bit;
    // A text that is not empty: the ids of its letters.
    if (letters && type.texts?.[k]) letters.write(node, key);
  }
  return mask;
}

/**
 * The default of a state definition, and its JSON, which cannot be
 * `undefined`.
 */
function defaultOf(definition: StateDefinition, type: string, key: string) {
  const value = definition.fromJSON(undefined);
  const stringified = JSON.stringify(
    definition.toJSON ? definition.toJSON(value) : value,
  );
  if (stringified === undefined) {
    throw new Error(
      `JSON serialization of the default value for state '${key}' of node type '${type}' is 'undefined', which is not allowed.`,
    );
  }
  return { value, stringified, json: JSON.parse(stringified) as Json };
}

/**
 * The `additionalState` of a node type (see `AdditionalState`). `declared`
 * is the type's declared keys: a name cannot be one of them. A name is a key
 * of the node's state, written with the operations of a declared key.
 */
function additionalStateOf(
  type: string,
  definition: StateDefinition,
  declared: Record<string, StateDefinition>,
): AdditionalState {
  if (textEngines.has(definition))
    throw new Error(
      `The additionalState of node type '${type}' cannot be a text().`,
    );
  const defaults = defaultOf(definition, type, "additionalState");
  const defaultValue = defaults.value;
  const defaultJson = defaults.json;
  const checked = (name: string) => {
    if (Object.hasOwn(declared, ownKey(name)))
      throw new Error(
        `'${name}' is a declared key of node type '${type}': it is not additional state.`,
      );
    return name;
  };
  const methods = (
    node: DocNode<UnsafeDefinition>,
  ): AdditionalStateMethods<unknown> => ({
    get: (name) => {
      const state = node["_state"];
      return checked(name) in state ? state[name] : defaultValue;
    },
    // Only a value, never an updater: a function is a value like any other.
    // A missing name is at the default, but one that holds another value
    // (the `null` of a definition whose default is not `null`) is not.
    set: (name, value) =>
      withTransaction(node.doc, () => {
        const current = node["_current"]();
        const state = current["_values"]();
        if (
          checked(name) in state
            ? state[name] === value
            : value === defaultValue
        )
          return;
        writeState(current, state, name, value);
      }),
    keys: () => {
      const keys: string[] = [];
      const state = node["_state"];
      for (const key in state) if (stores(key, state[key])) keys.push(key);
      return keys;
    },
  });
  const stores = (key: string, value: unknown) =>
    !Object.hasOwn(declared, key) &&
    !equalJson(ops.stateValueToJson(type, key, definition, value), defaultJson);
  return { definition, defaultJson, stores, methods };
}

/**
 * The methods of one state key, chosen once per node definition. Reading
 * `node.state[key]` only binds them to the node, so `get`, `set` and
 * `getPrev` can still be called on their own (`this: void`).
 */
function stateKeyMethods(
  key: string,
  definition: StateDefinition,
  defaultValue: unknown,
) {
  const methods = defaultMethods(key, defaultValue);
  // Called through `definition` (it may use `this`); `?.` only narrows the
  // type, the branch already checked it.
  if (definition.methods)
    return (node: DocNode<UnsafeDefinition>): StateKeyMethods =>
      definition.methods?.(methods(node));
  return methods;
}

/** The default methods of one state key (see `stateKeyMethods`). */
function defaultMethods(key: string, defaultValue: unknown) {
  // The logic is written inside each method instead of calling a shared
  // helper: an extra call per read measured ~50% slower once optimized.
  return (node: DocNode<UnsafeDefinition>): DefaultStateMethods<unknown> => ({
    get: () => {
      const state = node["_state"];
      return key in state ? state[key] : defaultValue;
    },

    /**
     * sets the state established by NodeDefinition. Like with `React.useState`
     * you may directly specify the value or use an updater function that will
     * be called with the previous value of the state on that node (which will
     * be the `defaultValue` if not set).
     *
     * @example
     * ```ts
     *   // set it directly
     *   docnode.state.counter.set(1);
     *   // or use an updater function:
     *   docnode.state.counter.set((current) => current + 1);
     * });
     * ```
     *
     * @param valueOrUpdaterFn The value or updater function
     */
    set: (valueOrUpdaterFn) =>
      withTransaction(node.doc, () => {
        // After an undo, the node the document has (see `_current`).
        const current = node["_current"]();
        const state = current["_values"]();
        state[key] ??= defaultValue;
        if (state[key] === valueOrUpdaterFn) return;

        const value =
          typeof valueOrUpdaterFn === "function"
            ? (valueOrUpdaterFn as (prev: unknown) => unknown)(state[key])
            : valueOrUpdaterFn;
        writeState(current, state, key, value);

        // TODO: Subdocs. This is not implemented yet
        // if (valueOrUpdaterFn instanceof Doc) {
        //   if (node._state[key]) throw new Error("Can't change a Doc reference");
        //   // @ts-expect-error - read-only property
        //   valueOrUpdaterFn.parentDoc = node.doc;
        //   const topLevelDoc = node.doc.getTopLevelDoc();
        //   topLevelDoc["_subDocs"].set(valueOrUpdaterFn.id, valueOrUpdaterFn);
        //   node._state[key] = valueOrUpdaterFn;
        //   return node;
        // }
      }),

    getPrev: () => {
      // I am not 100% sure if the condition should be:
      // if (!doc._nodeMap.has(node.id) || doc._diff.inserted.has(node.id))
      // Allowing getPrev on nodes that haven't been updated is an anti-pattern.
      // It means the user is likely dirty-checking all nodes.
      // But shouldn't it still not throw an error and leave it up to the user's decision?
      const doc = node.doc;
      const id = node["_id"];
      if (id === undefined || !doc["_diff"].updated.has(id))
        throw new Error(
          [
            "getPrev cannot be used on nodes that are not attached or that",
            "have been inserted in the current transaction. Usually, you",
            "will want to use getPrev with nodes from diff.updated.",
          ].join(" "),
        );
      // In `crdt()`, a value that a batch of others changed has no inverse.
      const theirs = doc["_crdt"]?.prevValues?.get(id);
      const maybePrevState =
        theirs && key in theirs
          ? theirs[key]
          : doc["_inverseOperations"][1].get(id)?.[key];
      return maybePrevState !== undefined
        ? [true, ops.parseStateKey(node, key, maybePrevState)]
        : [false, node["_state"][key]];
    },
  });
}

/**
 * Sets `key` of the node's `state` (its `_values`) to `value`, with its
 * operation and inverse.
 */
function writeState(
  node: DocNode,
  state: Record<string, unknown>,
  key: string,
  value: unknown,
) {
  // [#4GOSK] we update patchState only when setting state for an attached
  // node or when inserting a node, but not when setting state for a node
  // that is not attached yet
  const isAttached = node["_isAttached"]();
  if (isAttached) ops.onSetState.inverseOps(node, key);
  // Frozen in development: a value changed in place would change the
  // document without an operation (see `freezeInDev`).
  state[key] = freezeInDev(value);
  if (isAttached) ops.onSetState.operations(node, key);
}

/**
 * The sessions of a stored document (see `writeSessions`), checked: the
 * same sessions an id read as text could have (see `clockAt`), before any is
 * registered.
 */
function readStoredSessions(text: unknown) {
  const sessions = readSessions(text);
  if (
    !sessions ||
    sessions.some(
      (session) => session === "" || session.length > MAX_SESSION_LENGTH,
    )
  )
    throw new Error(
      "Invalid stored document: it has a session that is not valid.",
    );
  return sessions;
}

/** The three columns of the ids of a stored document (see `IdsWriter`). */
function readIds(columns: unknown, count: number) {
  // At most one run per node.
  const ids = readIdColumns(columns, count);
  if (!ids)
    throw new Error(
      "Invalid stored document: it has a column that is not valid.",
    );
  return ids;
}

/**
 * `values` with each run of places of the integer column, `0`s, as one
 * negative number: `[0, 0, 0]` is `[-3]`. One loop over the values once they
 * are all written, not a check per value while they are.
 */
function joinPlaces(values: Json[]) {
  let to = 0;
  for (let at = 0; at < values.length; ) {
    const value = values[at]!;
    if (value !== 0) {
      values[to++] = value;
      at++;
      continue;
    }
    let end = at + 1;
    while (end < values.length && values[end] === 0) end++;
    values[to++] = end - at === 1 ? 0 : at - end;
    at = end;
  }
  values.length = to;
  return values;
}
