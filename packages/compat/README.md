Converts documents saved by older versions of DocuKit to the current format:

- `@docukit/compat/docnode`: `fromLegacyJson` and `upgradeOperations`, for documents and operations of `@docukit/docnode` 0.4, and `fromV05Json`, for documents of `@docukit/docnode` 0.5.
- `@docukit/compat/docnode-lexical`: `fromLegacyLexicalJson`, for documents of `@docukit/docnode-lexical` 0.4, and `fromV05LexicalJson`, for the ones of 0.5.

```bash
npm install @docukit/compat
# To convert Lexical documents, also @lexical/headless,
# at the exact version of your lexical (here, 0.54.0):
npm install @lexical/headless@0.54.0
```

Visit [our website](https://docukit.dev) for documentation and more.
