---
name: record-pr-demo
description: Use when a DocuKit pull request fixes or changes something that people see or do in an editor or in the docs site. Records the bug on the base branch and the result on the PR branch as two short videos (or screenshots when motion adds nothing) and adds them to the PR description.
---

# Record a PR Demo

Record a DocuKit change on the base branch (before) and on the PR branch (after), check both videos, and add them to the PR description.

These are demonstrations for reviewers, not screenshot tests.

## What to record

DocuKit is a library, so a change needs a page that shows it:

- **A binding, a CRDT or an undo bug:** the [stage](references/stage.md). It puts two or more people side by side, each with a Lexical editor of the same document. They can go offline, edit at the same time, reconnect and reload. It runs the packages of any git ref, so the before take needs no second worktree.
- **The docs site and its demos:** the docs app, on ports of its own. See [recording.md](references/recording.md#record-the-docs-site).

A change that nobody can see (types, internals, speed, bundle size) needs no demo.

## Local pages only

Record only pages served from this machine, with made-up content. Never record docukit.dev, a Vercel preview or anybody's data. The recorder refuses a `--base-url` that is not a loopback or `.localhost` address.

## Before and after

Record the same walkthrough twice, from the same opening state:

- **Before:** the base branch of the PR. In a stack, that is the PR below, not `main`.
- **After:** the PR branch.

For a bug fix, use `change.kind: "Bug"` before and `"Fix"` after. For anything else, use `"Feature"` in both and say "Before" or "After" in the title. Set `kind: "Bug"` on a step only when that step shows the failure.

Assert what the viewer should see at the end: the wrong result before, and the right one after. A before take that does not reproduce the bug is a failed take.

Use screenshots when motion adds nothing, such as a change of style or copy: run the scenario in `preview` mode on both refs. When in doubt, record video.

## Self-review, then upload

Do not wait for approval before uploading. Watch each final file and check it against the completion criteria. Then upload it to the PR, and show the user those same files with the PR link. If they reject a take, record another one and replace it in the description.

Never commit demo media, and never upload it anywhere other than the PR. Do not upload rejected takes, intermediate files or files that you have not watched.

## Workflow

1. Read the diff and its tests. Choose the smallest flow that shows the change: 2 to 6 visible actions. Use words from daily life in the document ("Tent", "Food"), not "item 1".
2. For the stage, write one demo module in `/tmp` and serve it twice, once per ref. See [stage.md](references/stage.md).
3. Write the two scenarios in `/tmp`, for example `/tmp/docukit-pr-demo-lists-before.ts` and `-after.ts`. See [recording.md](references/recording.md) for the helpers and [window-chrome.md](references/window-chrome.md) for the step notes.
4. Iterate with `validate` (no video, a few seconds) and `preview` (one PNG).
5. Record each one:

   ```bash
   node .agents/skills/record-pr-demo/scripts/prepare-demo.ts candidate \
     --scenario /tmp/docukit-pr-demo-lists-before.ts \
     --label lists-before-take-1 \
     --base-url http://localhost:4501 \
     --viewport 900x520
   ```

   It validates, records, converts to MP4 and writes a contact sheet, a copy of the scenario and a manifest with hashes. It never overwrites a take: use a new label for each one.

6. Watch each video from start to end. If you cannot play video, read one frame per second:

   ```bash
   ffmpeg -i <take>.mp4 -vf "fps=1,scale=900:-1,tile=3x6:padding=6" -frames:v 1 <take>-frames.png
   ```

7. Verify the manifests and upload. See [publishing.md](references/publishing.md).
8. Check that the PR shows the players, stop the servers that you started and delete your temporary files. Show the user the local videos and the PR link.

## Completion criteria

- Both takes start from the same state, follow the same steps and end on visible proof.
- Somebody who has not read the PR understands what goes wrong, from the video alone.
- The first frame shows the page, not a blank screen.
- The scenario drives the page with real clicks, keys and scrolling.
- Text is readable at the width of a PR description. Prefer a small viewport (`900x520` for two people) to a large one with empty space.
- The uploaded files are the ones that you watched: `verify` passes right before the upload.
- The previous PR description is intact and ends with `## Before and after` and the two videos.
- No media, temporary scenario or server of yours remains.

What the user asks for in a demo wins over these preferences, except that recordings only run against local pages and that you watch the files before uploading them.
