Thanks for contributing to Docukit!

## Local Development

### Prerequisites

- Node.js >= 22
- [pnpm](https://pnpm.io/) 9.10+

### Getting Started

```bash
pnpm install
pnpm dev
```

`pnpm dev` automatically:

1. Launches the docs site with [Turbo](https://turbo.build/)
2. Starts the DocSync examples server on port 8081

The two main apps are:

| App      | Port             | Description                                             |
| -------- | ---------------- | ------------------------------------------------------- |
| **docs** | `localhost:3000` | Documentation site and examples playground              |
| DocSync  | `localhost:8081` | WebSocket server used by the examples and homepage demo |

The playground includes two examples:

- **Editor** (`/examples/editor`) — A Lexical rich text editor with real-time collaboration via DocSync. Demonstrates `docnode-lexical` integration.
- **Subdocs** (`/examples/subdocs`) — Hierarchical document structure with nested navigation. Shows how to build tree-based UIs with DocNode.

## Contributor License Agreement (CLA)

By submitting a contribution to this repository, you agree to the following:

1. You grant the repository owner a perpetual, worldwide, royalty-free license to use, modify, distribute and sublicense your contribution.
2. You affirm that your contribution does not contain any third-party code or intellectual property that could violate the repository's license terms.

## Release Process

Releases are driven end-to-end by the `/release` skill in Claude Code. From a clean working tree, run:

```
/release
```

The skill walks you through every step: creating the release branch, running `pnpm bump`, sanity-checking the bump, drafting the changelog, reviewing, and opening the PR. Merging the resulting `chore: release v<version>` PR into `main` triggers the GitHub Actions workflow that publishes to npm and creates the GitHub release.

### Canary

In **Actions → Canary → Run workflow**, choose `main` or a branch you want to test, and `minor` if it has breaking changes. Any branch updates the shared npm `canary` tag (`npm i @docukit/docnode@canary`) and https://canary.docukit.dev to that branch's commit. Each public package gets a version like `0.5.2-canary.<UTC date and time>` (`patch`) or `0.6.0-canary.<UTC date and time>` (`minor`), and the docs banner links to the commit. Nothing is committed, and the stable `latest` tag and https://docukit.dev do not change.

If npm publishing succeeds but deploying the docs fails, open that run and choose **Re-run failed jobs**. This retries the docs for the original commit without publishing to npm again. The deploy stops if any package's `canary` tag no longer points to that commit. Starting a new run for an already published commit skips both publishing and deploying.
