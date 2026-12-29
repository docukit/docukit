## Collaboration Rules

- When I ask a question or describe a problem, start by brainstorming a few potential solutions.
- Show example code for each and help me compare them.
- Ask which one we should try together.

## Git Rules

- Read-only git commands are always allowed, such as `git status`, `git diff`, `git show`, `git log`, and `git branch --show-current`.
- When I ask for work to land in a branch or PR (for example "commit it", "push it", "put it in #123", "open a PR"), you may stage, commit, push, create branches, open draft PRs and rebase the PRs above it in a stack, without asking for each git command. Fix forward: add new commits, never amend or squash unless I ask, and force-push only with `--force-with-lease` on PR branches after a rebase.
- Fixing code, editing docs or running tests alone is not a request to commit. Leave those changes uncommitted.
- Always ask first before merging or closing PRs, deleting remote branches, force-pushing the default branch, publishing releases, or discarding work (`git reset --hard`, `git restore`, `git clean`, `git checkout -- <file>`, `git stash drop`). Never use a bare `git stash` or `git stash pop`.

## Pull request demos

- A pull request that fixes or changes what people see or do, in an editor or in the docs site, includes a before and an after recorded with the `record-pr-demo` skill (`.agents/skills/record-pr-demo`), or before and after screenshots when a video adds nothing.

## Implementation Loop

- After I decide, implement the chosen path.
- Keep refining until:
  - In `pnpm test:coverage:once` all tests and pass, and coverage is 100% in the docnode package (you can ignore docsync coverage)
  - In `pnpm fix` all pass.
- Vitest tests should never take more than 8 seconds. If this happens, investigate the regression and let us know so we can fix it.

## DocSync Architecture Rules

**CRDT Agnostic:** DocSync must remain completely CRDT-agnostic. It should work with Yjs, Loro, DocNode, or any other CRDT library without inspecting or understanding the structure of operations or documents.

- **NEVER** inspect node IDs, operation contents, or document structure

### DocSync migrations

- In `packages/docsync`, bump `VERSION` in `src/shared/version.ts` for breaking changes to the wire protocol, stored format or IndexedDB schema. Use that same version for the handshake, BroadcastChannel and per-account database name (`docsync:v<VERSION>:<userId>`).
- Start each version with a fresh IndexedDB database at schema version 1. Leave previous databases untouched so an older tab or worker can stay open without blocking the new version.
- Local storage covers temporary disconnects. After a version change, clients rebuild from the server. Unsent edits stay in the old database and do not carry over. Document this in upgrade notes and test with the old database open and edits pending.

### DocSync Cleanup Rules

- In `packages/docsync2`, do not add cleanups, disposers, or unsubscribe flows automatically.
- First prove with an integration or GC test that there is a real memory leak that the JavaScript garbage collector cannot collect. `tests/docsync2/client/queries/getDoc/GC.test.ts` may be useful, or it may need to be improved.
- Before proposing cleanup, first check whether references are already lost naturally, whether DocSync is storing unnecessary references, or whether TanStack Query already owns that state.
- If cleanup still seems necessary after that investigation, compare realistic alternatives and explain the pros and cons before implementing it.

### DocSync Test Rules

- In `packages/docsync2`, prefer integration tests that include the full client-server architecture, or UI tests when the behavior is user-facing.
- Avoid unit tests and partial integration tests with mocked parts by default. If one seems valuable because it checks complex behavior, first explain the mock, compare it with integration or UI alternatives, and wait for approval.
- Do not add very low-level tests for trivial behavior, such as a function throwing when it misses a TypeScript-required parameter, or a very small function with obvious behavior.

## Tests

- Test files should be highly declarative and easy to understand. Extract repetitive utilities, setup, or cleanup functions into utils.ts files.
- Use `checkUndoManager(...)` to wrap as much `docnode` test logic as is practical.
- Do your best to ensure that `await tick()` uses the default value of 3ms, or 10ms in some suites. If a longer wait time is required anywhere, it's a sign that there's something that needs optimization.
- The pattern for exporting private APIs is to use class methods and properties prefixed with `private`. TypeScript allows access to these from outside the class using bracket notation. If you don't recognize the method, you may need to change it to `protected` in your source code. Never export top-level internal modules, nor use assertions to cast an internal property.
  - **IMPORTANT**: When writing tests that need to access internal class properties, ALWAYS change those properties from `private` to `protected` in the source code. Then use bracket notation (e.g., `instance["_property"]`) in tests WITHOUT any type assertions (`as`, `as any`, `as unknown as`). Never use type assertions to access private/internal properties - change them to `protected` instead.
  - **Accepted exception:** `@docukit/docnode-lexical/internal` may export `_INTERNAL_setupUndoManager` for tests that need to validate the undo binding without mounting React.

## TypeScript Rules

- **NEVER add `any` (or `as any`, `as unknown as ...`, etc.) without first stopping, presenting every alternative you can think of, and waiting for explicit approval.** This applies to both implementation code and tests, to both new code and edits to existing code, and to both function signatures (including generic defaults like `<T = any>`) and local values. If TS inference is failing, the right move is to surface the problem and the trade-offs — not to silence it with `any`. Even if the existing code already used `any`, do not preserve it without asking.
- Use TypeScript inference as much as possible. Do not add explicit return types, object shape types, or wrapper aliases when the inferred type is clear and stable from the implementation.
- For DocuKit functions and APIs whose implementation we control, never call a function with an explicit type parameter. Let TypeScript infer it. For example, write `createQueryResultReducer(...)`, not `createQueryResultReducer<Data>(...)`.
  - Accepted exception: `serverProvider` factory calls may use explicit type parameters when TypeScript cannot infer the serialized document and operation types from context.
  - This restriction does not apply to external libraries. Explicit type parameters such as `openDB<DocNodeIDB<S, O>>(...)` are allowed; do not replace them with more complex variable annotations just to avoid type parameters.

## Export Rules

- Do not export types only because implementation code uses them internally.
- Export a type only when it is used by public docs, public tests, or a real user-facing API.
- Export as little runtime API as possible. Internal helpers should stay internal.
- If a rare test (or another DocuKit package) needs a complex internal runtime helper, export it from the package's `/internal` entry point (`src/exports/internal.ts`), never from its main entry, with the `_INTERNAL_` prefix and a JSDoc `@internal` note on the source symbol.

## Critical Rules for Agents

**If you cannot execute tests, you MUST fix that problem FIRST before working on anything else.**

- DO NOT assume you fixed a problem if you couldn't run tests to verify
- DO NOT ask the user to run tests and tell you what appears in console
- DO NOT continue with the "original problem" if you can't execute tests
- Tests MUST run successfully in the agent environment to iterate and verify fixes

---

## Troubleshooting

### `pnpm run check` fails with "Cannot find name 'LayoutProps'" or 'PageProps'

Next.js auto-generates these types in `.next/types/` during `next dev` or `next build`. Run `pnpm dev` (or `pnpm build`) first to generate them, then re-run `pnpm run check`. In CI this is not an issue because `pnpm build` runs before the check.

### Playwright Browser Tests Failing (For AI Agents)

⚠️ **This is an AI agent problem, not a user problem.** Users can run tests normally in their terminal.

**Root Cause:** Cursor's sandbox restricts Chromium's access to macOS display system.

**SOLUTION - ALWAYS use `required_permissions: ["all"]` for browser tests:**

```typescript
run_terminal_cmd({
  command:
    "cd /path/to/project && pnpm test:once tests/path/to/browser.test.ts",
  required_permissions: ["all"], // <-- THIS IS REQUIRED FOR BROWSER TESTS
});
```

**Before running browser tests, clean up processes:**

```bash
pkill -f "vitest" 2>/dev/null || true; killall -9 "headless_shell" 2>/dev/null || true
```

**DO NOT:**

- Run browser tests WITHOUT `required_permissions: ["all"]` - they will fail
- Reinstall Playwright or browsers (wastes time, doesn't fix the issue)
- Create npm scripts for this - it's an agent workflow issue, not a user issue
