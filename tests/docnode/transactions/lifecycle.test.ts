import { expect, test, describe } from "vitest";
import {
  Text,
  TextExtension,
  assertDoc,
  checkUndoManager,
  assertError,
  updateAndListen,
  humanReadableOperations,
  nextNodeId,
  text,
} from "../utils.js";
import { Doc, defineNode, type Extension } from "@docukit/docnode";
import { rowsOfOrdered, testMode } from "../../utils/mode.js";

describe("register lifecycle", () => {
  test("register is called when Doc is created", () => {
    let registerCalled = false;
    let receivedDoc: Doc | null = null;

    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        registerCalled = true;
        receivedDoc = doc;
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });

    expect(registerCalled).toBe(true);
    expect(receivedDoc).toBe(doc);
  });

  test("multiple extensions can have register hooks", () => {
    const callOrder: number[] = [];

    const Extension1: Extension = {
      register: () => {
        callOrder.push(1);
      },
    };

    const Extension2: Extension = {
      register: () => {
        callOrder.push(2);
      },
    };

    const Extension3: Extension = {
      register: () => {
        callOrder.push(3);
      },
    };

    new Doc({
      type: "root",
      mode: testMode(),
      extensions: [Extension1, Extension2, Extension3],
    });

    expect(callOrder).toStrictEqual([1, 2, 3]);
  });

  test("register without nodes extension works", () => {
    let called = false;

    const TestExtension: Extension = {
      register: () => {
        called = true;
      },
    };

    new Doc({ type: "root", mode: testMode(), extensions: [TestExtension] });

    expect(called).toBe(true);
  });

  test("update cannot be triggered during register", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        const node = doc.createNode(Text);
        node.state.value.set("test");
        doc.root.append(node);
      },
    };
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });
    assertDoc(doc, ["test"]);
  });

  test("update in a register with a normalizer", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        const node = doc.createNode(Text);
        node.state.value.set("test");
        doc.root.append(node);

        doc.onNormalize(() => {
          if (doc.root.first?.next) return;
          const node2 = doc.createNode(Text);
          node2.state.value.set("test2");
          doc.root.append(node2);
        });
      },
    };
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });
    assertDoc(doc, ["test", "test2"]);
  });

  test("normalizer is called onInit", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          if (doc.root.first) return;
          const node = doc.createNode(Text);
          node.state.value.set("test");
          doc.root.append(node);
        });
      },
    };
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });
    assertDoc(doc, ["test"]);
  });

  test("onChange fires only once for init normalizer mutations", () => {
    const changeLogs: number[] = [];
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          if (doc.root.first) return;
          const node = doc.createNode(Text);
          node.state.value.set("initial");
          doc.root.append(node);
        });
        doc.onChange(() => {
          changeLogs.push(1);
        });
      },
    };
    new Doc({ type: "root", mode: testMode(), extensions: [TestExtension] });
    expect(changeLogs).toStrictEqual([1]);
  });

  test("can register change event inside and outside register", () => {
    const logs: string[] = [];
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [
        TextExtension,
        {
          register: (doc) => {
            doc.onChange(() => {
              logs.push("inside");
            });
          },
        },
      ],
    });
    doc.onChange(() => {
      logs.push("outside");
    });
    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      node.state.value.set("test");
      doc.root.append(node);
    });
    expect(logs).toStrictEqual(["inside", "outside"]);
  });
});

describe("doc.onNormalize", () => {
  test("onNormalize can be called during register", () => {
    let normalizeCalled = false;

    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          normalizeCalled = true;
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });

    // Normalize should be called when a transaction is committed
    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      node.state.value.set("test");
      doc.root.append(node);
    });

    expect(normalizeCalled).toBe(true);
  });

  test("onNormalize throws when called outside register", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    });

    expect(() => {
      doc.onNormalize(() => {
        // This should never execute
      });
    }).toThrowError(
      "You can't register a normalize event listener outside the register callback of an Extension",
    );
  });

  test("onNormalize receives diff", () => {
    let receivedDiff: unknown = null;

    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(({ diff }) => {
          receivedDiff = diff;
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });

    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      node.state.value.set("test");
      doc.root.append(node);
    });

    expect(receivedDiff).toBeTruthy();
    expect(receivedDiff).toHaveProperty("inserted");
    expect(receivedDiff).toHaveProperty("deleted");
    expect(receivedDiff).toHaveProperty("moved");
  });

  test("multiple onNormalize callbacks can be registered", () => {
    const callOrder: number[] = [];

    const Extension1: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          callOrder.push(1);
        });
      },
    };

    const Extension2: Extension = {
      register: (doc) => {
        doc.onNormalize(() => {
          callOrder.push(2);
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [Extension1, Extension2],
      strictMode: false,
    });

    expect(callOrder).toStrictEqual([1, 2]);

    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      node.state.value.set("test");
      doc.root.append(node);
    });

    expect(callOrder).toStrictEqual([1, 2, 1, 2]);
  });

  test("onNormalize can mutate the document", () => {
    const Container = defineNode({ type: "container" });

    const TestExtension: Extension = {
      nodes: [Text, Container],
      register: (doc) => {
        doc.onNormalize(() => {
          // Ensure root always has at least one container
          if (!doc.root.first) {
            const container = doc.createNode(Container);
            doc.root.append(container);
          }
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
      strictMode: false,
    });

    // Initially, root should have a container node
    expect(doc.root.first).toBeTruthy();
  });

  test("onNormalize is called for every transaction", () => {
    let callCount = 0;

    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          callCount++;
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });

    checkUndoManager(3, doc, () => {
      // Transaction 1
      doc.root.append(doc.createNode(Text));
      doc.forceCommit();

      // Transaction 2
      doc.root.append(doc.createNode(Text));
      doc.forceCommit();

      // Transaction 3
      doc.root.append(doc.createNode(Text));
    });

    // In strict mode, normalize is called twice per transaction for validation
    // So we expect either 3 or 6 calls depending on strict mode
    // Let's check it's at least 3
    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  test("onNormalize callback can access document state", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          // Ensure we always have at least one text node
          if (!doc.root.first) {
            const node = doc.createNode(Text);
            node.state.value.set("default");
            doc.root.append(node);
          }
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
      strictMode: false,
    });

    assertDoc(doc, ["default"]);
    // Delete the node which will trigger normalize to add default
    doc.root.first!.delete();
    assertDoc(doc, []);
    doc.forceCommit();

    // After normalize, there should be a default text node
    assertDoc(doc, ["default"]);
  });

  test("There is an initial transaction separate from the subsequent update", () => {
    // Note: this is on purpose the same as the test above, but
    // the title is different because it test different things.
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          // Ensure we always have at least one text node
          if (!doc.root.first) {
            const node = doc.createNode(Text);
            node.state.value.set("default");
            doc.root.append(node);
          }
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
      strictMode: false,
    });

    assertDoc(doc, ["default"]);
    // Delete the node which will trigger normalize to add default
    doc.root.first!.delete();
    assertDoc(doc, []);
    doc.forceCommit();

    // If it weren't for the `forceCommit` that `main`
    // has after the register events, the `delete` would
    // be considered part of the same transaction, and
    // we would have square brackets here because `normalize`
    // wouldn't trigger again
    assertDoc(doc, ["default"]);
  });
});

describe("onNormalize in strict mode", () => {
  test("strict mode throws error if normalize mutates on second pass", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          // This will always add a node, which is not idempotent
          const newNode = doc.createNode(Text);
          newNode.state.value.set("added-by-normalize");
          doc.root.append(newNode);
        });
      },
    };

    // This should throw because normalize keeps mutating on second pass
    expect(() => {
      new Doc({
        type: "root",
        mode: testMode(),
        extensions: [TestExtension],
        strictMode: true,
      });
    }).toThrowError(
      /Strict mode has caught an error: normalize listeners are not idempotent. I.e, they should not mutate the document on the second pass./,
    );
  });

  test("strict mode validates normalize callbacks are idempotent", () => {
    let normalizeCount = 0;

    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          normalizeCount++;
          // This will mutate on every pass, which should fail in strict mode
          let count = 0;
          let node = doc.root.first;
          while (node) {
            count++;
            node = node.next;
          }
          if (count < 10) {
            const newNode = doc.createNode(Text);
            newNode.state.value.set(`node-${normalizeCount}`);
            doc.root.append(newNode);
          }
        });
      },
    };

    // In strict mode, this should throw because normalize keeps adding nodes
    expect(() => {
      new Doc({
        type: "root",
        mode: testMode(),
        extensions: [TestExtension],
        strictMode: true,
      });
    }).toThrowError(
      /Strict mode has caught an error: normalize listeners are not idempotent. I.e, they should not mutate the document on the second pass./,
    );

    // Verify normalize was called more than once due to strict mode
    expect(normalizeCount).toBeGreaterThan(1);
  });

  test("strict mode allows idempotent normalize callbacks", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          // Idempotent: only adds if there are no children
          if (!doc.root.first) {
            const node = doc.createNode(Text);
            node.state.value.set("default");
            doc.root.append(node);
          }
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
      strictMode: true,
    });

    // This should work because the callback is idempotent
    // Add then delete a node to trigger normalization
    const node = doc.createNode(Text);
    node.state.value.set("temp");
    doc.root.append(node);
    doc.forceCommit();

    node.delete();
    doc.forceCommit();

    assertDoc(doc, ["default"]);
  });
});

describe("onNormalize with operations", () => {
  test("normalize mutations are included in operations", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          // Add a suffix to ensure consistent state
          doc.root.descendants().forEach((node) => {
            if (node.is(Text)) {
              const value = node.state.value.get();
              if (!value.endsWith("-normalized")) {
                node.state.value.set(`${value}-normalized`);
              }
            }
          });
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
      strictMode: false,
    });

    checkUndoManager(1, doc, () => {
      updateAndListen(
        doc,
        () => {
          const node = doc.createNode(Text);
          node.state.value.set("test");
          doc.root.append(node);
        },
        (changeEvent) => {
          const readable = humanReadableOperations(doc, changeEvent);
          // The value should include the normalization suffix
          expect(
            readable.operations.some((op) => op.includes("test-normalized")),
          ).toBe(true);
        },
      );
    });

    assertDoc(doc, ["test-normalized"]);
  });
});

describe("lifecycle transitions", () => {
  test("lifecycle progresses from init to idle", () => {
    const stages: string[] = [];

    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        stages.push(doc["_lifeCycleStage"] as string);

        doc.onNormalize(() => {
          stages.push(doc["_lifeCycleStage"] as string);
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });
    stages.push(doc["_lifeCycleStage"] as string);

    // Should start in init, then move to idle
    expect(stages).toStrictEqual(["init", "normalize", "normalize2", "idle"]);

    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      doc.root.append(node);
    });

    // During transaction, normalize should be called
    expect(stages).toContain("normalize");

    // After transaction, should be back to idle
    expect(doc["_lifeCycleStage"] as string).toBe("idle");
  });

  test("cannot call onNormalize during update phase", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    });

    let normalizeCallAttempted = false;

    checkUndoManager(0, doc, () => {
      assertError(
        doc,
        () => {
          doc.onNormalize(() => {
            normalizeCallAttempted = true;
          });
        },
        "You can't register a normalize event listener outside the register callback of an Extension",
      );
    });

    expect(normalizeCallAttempted).toBe(false);
  });

  test("cannot call onNormalize during change event", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    });

    checkUndoManager(1, doc, () => {
      const unregister = doc.onChange(() => {
        expect(() => {
          doc.onNormalize(() => {
            // Should never execute
          });
        }).toThrowError(
          "You can't register a normalize event listener outside the register callback of an Extension",
        );
      });

      const node = doc.createNode(Text);
      doc.root.append(node);

      unregister();
    });
  });
});

describe("onNormalize edge cases", () => {
  test("empty onNormalize callback works", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          // Do nothing
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });

    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      doc.root.append(node);
    });

    expect(doc.root.first).toBeTruthy();
  });

  test("onNormalize callback that throws is propagated", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      register: (doc) => {
        doc.onNormalize(() => {
          if (!doc.root.first) return;
          throw new Error("Normalize error");
        });
      },
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });

    expect(() => {
      checkUndoManager(1, doc, () => {
        const node = doc.createNode(Text);
        doc.root.append(node);
      });
    }).toThrow("Normalize error");
  });

  test.each([
    { name: "throws", strictMode: false, pass: 1 },
    { name: "throws, in strict mode", strictMode: true, pass: 1 },
    { name: "throws on the second pass", strictMode: true, pass: 2 },
  ])(
    "a normalize listener that $name rolls back the whole transaction",
    ({ strictMode, pass }) => {
      let passes = 0;
      const doc = new Doc({
        type: "root",
        strictMode,
        mode: testMode(),
        extensions: [
          {
            nodes: [Text],
            register: (doc) =>
              doc.onNormalize(() => {
                const { last } = doc.root;
                if (!last?.is(Text) || last.state.value.get() !== "invalid")
                  return;
                if (++passes === pass) throw new Error("not valid");
              }),
          },
        ],
      });
      // Two changes: the rejected one has no event and cannot be undone.
      checkUndoManager(2, doc, () => {
        doc.root.append(...text(doc, "1", "2"));
        doc.forceCommit();
        const saved = doc.toJSON();

        doc.root.first!.delete();
        doc.root.append(...text(doc, "invalid"));
        expect(() => doc.forceCommit()).toThrowError("not valid");
        assertDoc(doc, ["1", "2"]);
        expect(doc.toJSON()).toStrictEqual(saved);

        doc.root.append(...text(doc, "3"));
      });
      assertDoc(doc, ["1", "2", "3"]);
    },
  );

  test("extension without register still works", () => {
    const TestExtension: Extension = {
      nodes: [Text],
      // No register
    };

    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TestExtension],
    });

    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      node.state.value.set("test");
      doc.root.append(node);
    });

    assertDoc(doc, ["test"]);
  });

  test("if normalize reverts the tx, the change event should not be triggered", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [
        TextExtension,
        {
          register: (doc) => {
            doc.onNormalize(({ diff }) => {
              diff.inserted.forEach((id) => {
                const node = doc.getNodeById(id);
                node?.delete();
              });
            });
          },
        },
      ],
    });

    checkUndoManager(0, doc, () => {
      const node = doc.createNode(Text);
      doc.root.append(node);
    });
    assertDoc(doc, []);
  });
});

describe("applyOperations", () => {
  test.runIf(rowsOfOrdered)(
    "applyOperations triggers events with manual operations",
    () => {
      const doc = new Doc({
        type: "root",
        mode: testMode(),
        extensions: [TextExtension],
      });
      const nodeId = nextNodeId(doc);

      checkUndoManager(1, doc, () => {
        // The head is the node's id: `1` is that node.
        doc.applyOperations([nodeId, [0, "text"], [3, 1, "value", "test"]]);
      });
      assertDoc(doc, ["test"]);
    },
  );
});

describe("dispose", () => {
  test("dispose throws if called during an update event", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    });
    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      doc.root.append(node);
      expect(() => {
        doc.dispose();
      }).toThrowError("You can't dispose a document during the update stage");
    });
  });

  test("dispose throws if called during a change event", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    });
    doc.onChange(() => {
      expect(() => {
        doc.dispose();
      }).toThrowError("You can't dispose a document during the change stage");
    });
    const node = doc.createNode(Text);
    doc.root.append(node);
    doc.forceCommit();
  });

  test("dispose throws if called during a normalize event", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [
        TextExtension,
        {
          register: (doc) => {
            doc.onNormalize(() => {
              expect(() => {
                doc.dispose();
              }).toThrowError(
                "You can't dispose a document during the normalize",
              );
            });
          },
        },
      ],
    });
    checkUndoManager(1, doc, () => {
      const node = doc.createNode(Text);
      doc.root.append(node);
    });
  });

  test("can't update a document after being disposed", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    });
    const node = doc.createNode(Text);
    doc.dispose();
    expect(() => {
      doc.root.append(node);
    }).toThrowError("You can't trigger an update inside a disposed stage");
  });
});

describe("change event", () => {
  // Listeners may copy, serialize or inspect the event: its shape is public.
  test("is a plain object with the same own properties", () => {
    const doc = new Doc({
      type: "root",
      mode: testMode(),
      extensions: [TextExtension],
    });
    updateAndListen(
      doc,
      () => doc.root.append(doc.createNode(Text)),
      (event) => {
        expect(Object.getPrototypeOf(event)).toBe(Object.prototype);
        expect(Reflect.ownKeys(event)).toStrictEqual([
          "operations",
          "inverseOperations",
          "diff",
          "flags",
        ]);
        const { operations, inverseOperations, ...data } =
          Object.getOwnPropertyDescriptors(event);
        for (const getter of [operations, inverseOperations]) {
          expect(typeof getter.get).toBe("function");
          expect({ ...getter, get: undefined }).toStrictEqual({
            get: undefined,
            set: undefined,
            enumerable: true,
            configurable: true,
          });
          // It writes its batch once, and works on its own.
          expect(getter.get?.call(undefined)).toBe(getter.get?.call(event));
        }
        const value = { writable: true, enumerable: true, configurable: true };
        expect(data).toStrictEqual({
          diff: { ...value, value: doc["_diff"] },
          flags: { ...value, value: doc["_transactionFlags"] },
        });

        const copy = {
          operations: event.operations,
          inverseOperations: event.inverseOperations,
          diff: event.diff,
          flags: event.flags,
        };
        expect({ ...event }).toStrictEqual(copy);
        expect(JSON.stringify(event)).toBe(JSON.stringify(copy));
      },
    );
  });
});
