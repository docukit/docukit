# @docukit/docnode-lexical-flat

A binding between [Lexical](https://lexical.dev) and
[DocNode](https://docukit.dev) that keeps all the lines of a document in one
text. `@docukit/docnode-lexical` keeps a tree of nodes instead.

It is a prototype: it is not published, and its documents can change without an
upgrade. A document of one binding does not open in the other one.

```tsx
import { crdt, Doc } from "@docukit/docnode";
import { createLexicalDocNodeConfig } from "@docukit/docnode-lexical-flat";
import { DocNodePlugin } from "@docukit/docnode-lexical-flat/react";

const doc = new Doc(createLexicalDocNodeConfig({ mode: crdt() }));

<LexicalComposer initialConfig={config}>
  <DocNodePlugin doc={doc} presence={presence} setPresence={setPresence} />
  <RichTextPlugin {...props} />
</LexicalComposer>;
```

Without React, `syncLexicalWithDoc(editor, doc, { setPresence, user })` returns
what unbinds them, and `updatePresence(editor, presence)` shows the cursors of
the other people.

A new document has no lines. If a server makes it, it can do that as a user would:
with `createHeadlessEditor` of `@lexical/headless`, `syncLexicalWithDoc` and an
update that appends the first paragraph.

It needs Lexical 0.54 or newer: how a node is stored comes from what its class
declares in `$config()`.

[DESIGN.md](./DESIGN.md) says what it stores, and why.
