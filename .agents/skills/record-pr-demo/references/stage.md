# The stage

`scripts/serve-stage.ts` serves a page with two or more people, side by side. Each one has a Lexical editor and a document of their own, kept in sync by a server in the same page. Use it for anything that happens in an editor, alone or with others.

## Write the demo module

It sets the document, the people and the buttons. Create it in `/tmp`:

```ts
import { $createListItemNode, $createListNode } from "@lexical/list";
import { $createTextNode, $getRoot } from "lexical";

const items = ["Pack", "Tent", "Food", "Water"];

export default {
  $content: () => {
    $getRoot().append(
      $createListNode("bullet").append(
        ...items.map((text) =>
          $createListItemNode().append($createTextNode(text)),
        ),
      ),
    );
  },
  toolbar: ["Indent", "Outdent"],
  people: [{ name: "Ana" }, { name: "Bob" }],
};
```

`StageDemo` in [stage.ts](../../../../tests/stage/stage.ts) has every option:

- `toolbar`: the buttons that the demo needs, by their label. Leave out the rest, so that viewers do not wonder about them.
- `people[].nodes` and `people[].buttons`: the node classes and the actions of one person's app. They can differ, for example to show an old version of an app next to a new one.
- `people[].note`: what is different about that person, next to their name.
- `mode`: `"ordered"` by default. In `"crdt"`, random ids decide some conflicts, so two takes can end in different ways. Use it only when the change is about `crdt()`, and look for a flow that always ends the same.

The module can import `lexical`, every `@lexical/*` package that `tests/package.json` has, and `@docukit/*`.

## Serve the two refs

```bash
git fetch origin
node .agents/skills/record-pr-demo/scripts/serve-stage.ts \
  --demo /tmp/docukit-pr-demo-lists.ts --ref origin/main --port 4501
node .agents/skills/record-pr-demo/scripts/serve-stage.ts \
  --demo /tmp/docukit-pr-demo-lists.ts --port 4502
```

`--ref` runs the source of the packages at that commit. It is copied to `.test-results/pr-demo`, which git ignores. Without it, the stage runs the working tree. Both use the installed dependencies: if the PR changes the version of Lexical, serve the base from a worktree with its own `pnpm install`.

Each server runs until you stop it. Reload the page after a change in the demo module. For a new commit of a branch, start the server again.

## Drive it

```ts
const person = (name: string) => page.getByRole("region", { name });

await click(page.getByRole("button", { name: "Go offline" }));
await click(person("Ana").getByText("Tent", { exact: true }));
await click(person("Ana").getByRole("button", { name: "Indent" }));
await click(page.getByRole("button", { name: "Reconnect" }));
await click(person("Bob").getByRole("button", { name: "Reload" }));
```

- **Go offline / Reconnect** disconnects everybody. While offline, nobody sees what the others do. That is how two edits happen at the same time.
- **Reload** opens the document of the server again for one person, as when they load the page. It shows whether the open editor and the document agree. It does nothing while offline.
- The editor of a person is `getByRole("textbox", { name: "Editor of Ana" })`.
