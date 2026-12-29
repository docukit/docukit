# Publishing Before/After Media

Read this reference after you have watched the final local files and they pass the skill's completion criteria. No user approval is needed before uploading.

## Verify the reviewed bytes

Verify each saved candidate manifest immediately before upload:

```bash
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts verify \
  --manifest /tmp/docukit-pr-demo-feature-before-take-1.json
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts verify \
  --manifest /tmp/docukit-pr-demo-feature-after-take-1.json
```

This recomputes the SHA-256 digest and file size for the manifest's MP4 and checks the saved scenario snapshot against its recorded hash. If verification fails, do not upload. Watch the changed file again first. Screenshots from `preview` mode have no manifest: record their SHA-256 (`shasum -a 256 <file>`) when you check them and recompute it before upload.

## Choose how to attach

Media goes only into the PR on GitHub, as a GitHub attachment. Never commit it, and never substitute a release asset, Git LFS, a repository URL, or a third-party host.

1. Confirm `gh auth status` succeeds and check whether the installed GitHub CLI supports attachments (`gh pr edit --help` lists `--attach`). If it does, use the commands below.
2. Otherwise, if browser automation is available in a browser where the user is already signed in to GitHub, attach the reviewed files through the PR description editor. Do not sign in on the user's behalf.
3. Otherwise, give the user the reviewed file paths and the exact section to append, and ask them to drag the files into the PR description editor.

## Append to the PR description by default

Read the complete current body with `gh pr view <number-or-url> --json body` and save it before editing. Preserve that body verbatim, including all existing sections, links, and attachments. Append blank lines followed by this final section, keeping each media reference alone in its paragraph:

```md
## Before and after

**Before**

![](/absolute/path/to/docukit-pr-demo-feature-before-take-1.mp4)

**After**

![](/absolute/path/to/docukit-pr-demo-feature-after-take-1.mp4)
```

Write the complete combined body to `/tmp/docukit-pr-body-with-demo.md`. Re-read the remote body immediately before editing; if it changed, rebuild the combined body from the latest version so concurrent edits are preserved. Do not replace an existing before/after section or remove existing content without explicit instructions.

With a GitHub CLI that supports attachments:

```bash
gh pr edit <number-or-url> \
  --body-file /tmp/docukit-pr-body-with-demo.md \
  --attach /absolute/path/to/docukit-pr-demo-feature-before-take-1.mp4 \
  --attach /absolute/path/to/docukit-pr-demo-feature-after-take-1.mp4
```

GitHub CLI replaces the local references with the uploaded attachment URLs so they render as inline players or images. With browser automation or a manual upload, append the same section to the existing description and attach each reviewed file beneath its label.

Editing the description does not change the PR's review state. Leave a draft PR in draft.

## Use a comment only when explicitly requested

For an explicitly requested comment, create `/tmp/docukit-pr-demo-comment.md` with the same `## Before and after` section, and attach the files to the comment instead of the description:

```bash
gh pr comment <number-or-url> \
  --body-file /tmp/docukit-pr-demo-comment.md \
  --attach /absolute/path/to/docukit-pr-demo-feature-before-take-1.mp4 \
  --attach /absolute/path/to/docukit-pr-demo-feature-after-take-1.mp4
```

## Verify and clean up

Re-read the PR description and confirm the saved existing body is intact and the final `## Before and after` section contains both uploaded attachments, each in its own paragraph. Open the PR and confirm the players or images render at the bottom of the description. For an explicitly requested comment, verify them in that comment instead. Do not treat a successful command exit as sufficient proof.

After verification, remove temporary body snapshots, combined body or comment files, scenarios, plans, raw recordings, and recording-only fixtures. Stop the servers that you started, and remove the worktree of the base branch if you made one. Preserve the uploaded media and their take-specific `.scenario.ts` snapshots until the upload and rendering are confirmed; keep each script available alongside any retained video. Remove these review artifacts afterward only if the user does not want to keep them. Check `git status --short` and confirm no recording artifacts or temporary config changes remain.
