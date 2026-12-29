# Recording a PR Demo

Read this reference when preparing, recording, converting, or revising a local demo.

## Prerequisites

- Repository dependencies, installed with `pnpm install`.
- Chromium for Playwright (`pnpm exec playwright install chromium`).
- `ffmpeg` and `ffprobe` (for example `brew install ffmpeg` on macOS).

The scripts are TypeScript and run directly with Node, which strips the types. Check the tools in one command:

```bash
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts preflight
```

If something is missing, report it instead of capturing the screen in another way.

## Record the docs site

Editor changes use the [stage](stage.md). For the docs site and its demos, start the docs app on ports of its own. Do not use `pnpm dev` from the root: it kills whatever runs on ports 3000 and 8081.

```bash
pnpm turbo build '--filter=./packages/*'
export SKIP_ENV_VALIDATION=true DOCSYNC_PORT=8181 \
  DOCSYNC_SQLITE_PATH=/tmp/docukit-pr-demo.sqlite \
  NEXT_PUBLIC_DOCSYNC_SERVER_URL=ws://localhost:8181
pnpm --filter @docukit/docs docsync-server:dev
pnpm --filter @docukit/docs exec next dev -p 3100
```

Run each server in its own terminal. The DocSync one is only needed by the pages with a synced demo. `next dev` writes `docs/AGENTS.md`: delete it at the end. For the before take, do the same in a temporary worktree of the base branch, with other ports (`git worktree add /tmp/docukit-pr-demo-base origin/main`), and remove it at the end.

## Required window chrome

For presentation metadata, viewport resizing, and annotation APIs, read [window-chrome.md](window-chrome.md). Every scenario must export `presentation` with a change kind, title, and description. Validation, preview, and recording always use the shared chrome; there is no page-only mode.

## Plan the visible story

Keep the recording narrow. A useful plan identifies:

- the route and deterministic starting state;
- the exact interactions the reviewer needs to see;
- the final visible state that proves the change, on each branch;
- anything dynamic that must be seeded, hidden, or stabilized.

Prefer 10–45 seconds per take, and keep the before and after takes on the same path so reviewers can compare them. Avoid long typing sequences, setup screens, loading waits, repeated navigation, and unrelated UI. Use clear fixture labels that make sense without narration.

### Video or screenshots

Record video when the change involves interaction, motion, timing, focus, or a sequence of states. Use screenshots when motion adds nothing, such as a static styling, copy or layout change: write the scenario as usual, then run `preview` mode against each branch to capture the final state as a PNG with the same chrome:

```bash
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts preview \
  --scenario /tmp/docukit-pr-demo-sidebar-before.ts \
  --label sidebar-before \
  --base-url http://localhost:3100
```

## Editorial annotations over the recording

For a known step sequence, declare `presentation.annotationSteps` and select the [sidebar API](window-chrome.md#step-sidebar). Call `showAnnotation` when an explanation becomes relevant and `hideAnnotation` when it no longer applies. Keep the scenario’s change metadata constant. For a multi-step sidebar, supply the step’s one-based `index` and the full declared step count as `total` on every call. For a single current sidebar note without declared steps, `index` and `total` default to 1. If the scenario uses annotations, show the initial note before `ready()` and keep it visible at that marker. Starting annotations after an unannotated opening is rejected. Recordings without annotations remain supported. The shared component controls layout, progress, and transitions; see [window-chrome.md](window-chrome.md).

```ts
await showAnnotation({
  title: "What changed",
  body: "The sidebar stays collapsed after a reload.",
  index: 1,
  total: 2,
});
await pause(1600);
await hideAnnotation();
```

Do not inject annotations into the application. Use the annotation API without scenario CSS. Check text fit, contrast, and timing in the rendered MP4, and include substantive explanation in the written PR description as a text alternative.

## Scenario module

Create the scenario outside the repository as a TypeScript module, for example `/tmp/docukit-pr-demo-lists-after.ts`. It must export presentation metadata and default-export an async function. Everything a scenario needs arrives in its argument, so it imports nothing at runtime; a type-only import from the recorder is optional and is erased when Node loads the file:

```ts
import type {
  ScenarioContext,
  ScenarioPresentation,
} from "/absolute/path/to/docukit/.agents/skills/record-pr-demo/scripts/record-demo.ts";

const steps = [
  { title: "The list", body: "Ana and Bob have the same list." },
  { title: "Ana indents", body: "Ana indents Tent, and Bob sees it." },
];

export const presentation: ScenarioPresentation = {
  annotationSteps: steps,
  change: {
    kind: "Fix",
    title: "After: indent a list",
    description: "Ana and Bob see the same list.",
  },
};

export default async function scenario({
  baseURL,
  circleCursor,
  click,
  expect,
  page,
  pause,
  ready,
  showAnnotation,
}: ScenarioContext) {
  const person = (name: string) => page.getByRole("region", { name });
  const tent = (name: string) =>
    person(name).getByText("Tent", { exact: true });
  const step = (index: number) =>
    showAnnotation({ ...steps[index - 1]!, index, total: steps.length });

  await page.goto(baseURL);
  await expect(tent("Bob")).toBeVisible();
  await step(1);
  await ready();

  await step(2);
  await click(tent("Ana"));
  await click(person("Ana").getByRole("button", { name: "Indent" }));
  await expect(tent("Bob").locator("xpath=ancestor::ul")).toHaveCount(2);
  await circleCursor(tent("Bob"));
  await pause(1800);
}
```

Use only erasable TypeScript syntax (no enums or namespaces), because Node strips the types instead of compiling them. For the docs site, the `*.ui.test.ts` files under `tests/` are a good source of routes and accessible names.

The stage opens with the content of the demo module, so a scenario rarely needs fixtures.

### Optional fixtures

A scenario may export `setup({ request, baseURL, label })`, whose result arrives as `fixture`, and `teardown({ request, fixture, baseURL, label })`, which runs even when the walkthrough fails. Candidate mode runs both twice, once for the validation and once for the recording, so make them repeatable.

Use semantic locators where practical. Assert each important state before continuing so the recording fails instead of capturing the wrong screen. Let the final proof remain visible for at least a moment.

The recorder supplies:

- `chrome.back` / `chrome.forward`: visible recording-window history buttons. Use `await click(chrome.back)` or `await click(chrome.forward)` for paced pointer gestures; unavailable directions are disabled.
- `chrome.refresh`: reloads the application frame through the persistent toolbar button; use `await click(chrome.refresh)` for a visible refresh gesture.
- `baseURL`: normalized without a trailing slash;
- `click(locator, options?)`: smoothly moves to a locator, pauses, clicks, and pauses again;
- `expect`: Playwright assertions;
- `moveCursor(locator, options?)`: smoothly points at a locator and pauses without clicking;
- `circleCursor(locator, options?)`: approaches a visible target, makes two tight loops near its center, and eases to rest without clicking;
- `page`: the application iframe facade; navigation, locators, and evaluation target the app, while input devices and page events use the recording page;
- `pressKey({ key, settleMs = 800 })`: press a key or shortcut with an 80ms hold, then let its result settle; validation skips the hold and settling time. The key logger observes the real key event immediately. Override `settleMs` when an action needs more or less time;
- `pause(milliseconds = 700)`: a short presentation pause;
- `ready()`: marks the loaded opening state and holds it for 1.2 seconds; call it exactly once before the first visible interaction;
- `typeText({ locator, text, clear = false, delay = 50 })`: click to focus, optionally select all with `ControlOrMeta+A`, then type character by character;
- `scroll(locator, options?)`: defaults to wheel input with the cursor inside the visible target; use `{ input: 'wheel', cursorPlacement: 'inside' }` for paced wheel scrolling with position verification;
- `showAnnotation(options)` / `hideAnnotation()`: updates or clears the step note in the shared chrome panel;
- `label`: the normalized recording label.

## Gesture-based interactions

The scenario drives the same controls a person uses:

- Open the starting route with one `page.goto()` before `ready()`. Reach other routes by clicking visible links or buttons.
- Use the recorder's `click` helper for pointer actions. Use `pressKey({ key })` for shortcuts and navigation keys, and `typeText` or `page.keyboard.type()` for paced typing after focusing the control with a click. Do not use `fill()`, `selectOption()`, synthetic event dispatch, or DOM value assignments.
- Use `scroll` with `input: 'wheel'` and `cursorPlacement: 'inside'` for visible scrolling. Reveal offscreen controls with a wheel gesture before clicking them; do not rely on locator auto-scrolling.
- In the scenario function, create and reset content through these same gestures, including UI preparation before `ready()`. Put optional seeding and cleanup in `setup`/`teardown`, outside the walkthrough. Do not call endpoints or application functions, or change browser storage, to advance the walkthrough.
- Locators, assertions, network observation, and read-only DOM measurements may verify state. Presentation annotations, window framing, recording, encoding, and verification are harness operations.

For example, type into an editor through keyboard input:

```ts
await click(page.getByRole("textbox", { name: "Editor of Ana" }));
await pressKey({ key: "ControlOrMeta+A" });
await page.keyboard.type("Buy tickets", { delay: 50 });
await pressKey({ key: "Enter" });
```

If a refresh is part of the story, for example to show that a change survives a reload, use `await click(chrome.refresh)` and assert the resulting UI. This visibly clicks the persistent toolbar button, reloads only the app frame, and spins the icon while it loads. Do not call `page.reload()` to advance the application during the walkthrough.

The recorder supplies cursor and click feedback automatically. Scenarios do not mount or style it. A take has one page: to show two people, use the stage instead of two tabs.

Use `click` for visible interactions instead of calling `locator.click()` directly. Its defaults are a 450 ms eased cursor movement plus a 300 ms dwell before and after the click. `moveCursor` uses the same travel time and pauses for 300 ms after arriving. Override an individual action when the story needs more time:

```ts
await click(indent, { after: 900 });
await moveCursor(caption, { duration: 900, pauseAfter: 1200 });
```

Cursor travel duration includes browser input processing time. Use the gesture’s `pauseAfter` (or `click`’s `after`) for a single reading hold before continuing. A following `pause()` adds to that hold; reserve it for a separate reading moment.

Change the recording-wide defaults with `--mouse-move-ms` and `--interaction-pause-ms`. Keep a nonzero dwell for review recordings; faster values are mainly useful for recorder tests.

## Circle a result for emphasis

Use `circleCursor` selectively when the viewer should inspect a value or changed state. It moves to the area, makes two tight, slightly asymmetric loops near the focus point, and slows smoothly at the end. Ordinary navigation still uses `click` and `moveCursor`.

```ts
await circleCursor(person("Bob").getByText("Food"), {
  duration: 1200,
  pauseAfter: 700,
});
```

The default radius is 16 application CSS pixels, independent of the target's size. The gesture draws attention near a value rather than outlining the whole control. An optional positive `radius` adjusts the loop size. Use `position: { x, y }`, measured from the target padding box, to focus on a specific value within a larger control. Near a viewport edge the loop shifts inward to stay visible. It preserves focus and never clicks or draws on the application. Use the smallest meaningful visible locator; reveal offscreen targets with wheel scrolling first. Validation and screenshot preview retain the path but skip its presentation timing.

## Scroll with wheel gestures

Destructure `scroll` from the scenario argument and target the element whose `scrollTop` or `scrollLeft` changes, including an overflowing popup list. Always select wheel input and keep the pointer inside the target for real hit testing:

```ts
await scroll(tabsScroller, {
  axis: "x",
  to: "end",
  duration: 950,
  input: "wheel",
  cursorPlacement: "inside",
});
await click(revealedTab);
```

For menus, click the trigger, wheel-scroll the actual overflowing list, then click the revealed item. Use a selector from the real markup. The helper sends small timed wheel deltas and verifies the resulting position; it never repairs a failed wheel gesture by assigning scroll offsets. Hover changes are expected. Choose a cursor position or pause that keeps the interaction readable rather than hiding tooltips or mutating application styles.

`click` and `moveCursor` target the visible, unobstructed part of a control and never auto-scroll. Both the pointer and click use the same outer-page coordinates, including iframe scaling. An optional `position: { x, y }` is relative to the control's padding box in application CSS pixels and never falls back to another point. Clicks wait for enabled, stable controls and recheck the actual pointer position after the dwell; if the target moves away or becomes covered, the take fails rather than reporting a successful click.

Wait for completed application state before the next gesture. A selected item may update before its document content finishes loading or syncing: assert the visible content that proves the state, and start `page.waitForResponse()` before a click only when a known request must finish first. Match an item's name independently of status badges so repeat validation can find it.

The lower-level helper also supports `input: 'animation'` for recorder development. It assigns scroll offsets and is not permitted in demo scenarios. Raw wheel calls bypass the helper's pacing and verification; use the helper instead.

## Fast path

From the repository root:

```bash
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts candidate \
  --scenario /tmp/docukit-pr-demo-lists-after.ts \
  --label lists-after-take-1 \
  --base-url http://localhost:4502
```

Candidate mode automatically:

1. checks Playwright, Chromium, ffmpeg, ffprobe, that the base URL is local, and that the server answers;
2. validates the scenario without retaining video or presentation delays;
3. records once with human-readable pacing;
4. converts to H.264 MP4 and fully decodes it to detect corruption;
5. writes a six-frame contact sheet, a take-specific `.scenario.ts` copy, and a JSON manifest containing metadata and hashes;
6. removes the lossless Matroska intermediate after successful packaging.

It ends at the local review gate and never uploads.

Candidate mode refuses to overwrite an existing MP4, script snapshot, contact sheet, or manifest. It also rejects packaging if the scenario source changed during the take. Use a new take-specific `--label` for a revision so previously reviewed evidence remains intact.

During scenario development, use the faster modes independently:

```bash
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts validate \
  --scenario /tmp/docukit-pr-demo-lists-after.ts \
  --base-url http://localhost:4502

node .agents/skills/record-pr-demo/scripts/prepare-demo.ts preview \
  --scenario /tmp/docukit-pr-demo-lists-after.ts \
  --label lists-after \
  --base-url http://localhost:4502
```

`validate` runs the scenario without video or interaction delays. `preview` writes one final-state PNG, including the cursor position, so cursor and layout changes do not require a full recording. It writes `/tmp/docukit-pr-demo-<label>-preview.png` by default and is also how screenshot-only before/after evidence is captured.

After asserting the first meaningful state, call `await ready()` before the first interaction. Candidate mode uses that marker to trim browser startup and leaves a 1.2-second hold on the loaded page. Recording fails if the marker is missing. Inspect the first frame of the candidate, especially after a cold server start.

Useful options:

- `--base-url http://localhost:4502` (required except for `preflight` and `verify`)
- `--viewport 900x520` (default 1440x900)
- `--output /tmp/custom-demo.mp4`
- `--mouse-move-ms 450`
- `--interaction-pause-ms 300`
- `--contact-sheet /tmp/custom-demo-contact-sheet.png`
- `--manifest /tmp/custom-demo.json`

The lower-level `record-demo.ts` remains available for debugging the recorder itself. `convert-demo.ts` is used internally by `prepare-demo.ts` with the opening state marked by `ready()`. Use `prepare-demo.ts` for PR demos so conversion, verification, and cleanup stay together.

## Review the recording script

Each candidate saves the scenario module beside its MP4 as `<video-name>.scenario.ts`. The manifest records `scenarioSnapshot` and `scenarioSha256`; the original scenario path remains in `scenario`. Later edits to the working scenario do not change an earlier take's copy. The snapshot contains the scenario module, not its imported dependencies or the recorder runtime.

Present the script link alongside the video, using the absolute snapshot path, and open it in the editor when available. Keep scenarios readable: use multi-line TypeScript and identify preparation, annotations, interactions, and assertions clearly. For another take, edit the working scenario and use a new label; preserve earlier snapshots with their videos.

## Review the candidate

The command prints the MP4, duration, size, SHA-256, script snapshot, contact sheet, and manifest paths. Inspect the contact sheet first, then watch the entire video. Confirm that the opening frame is meaningful, actions are readable, no sensitive data is visible, the URL bar shows a local address, and the final state proves the change. Check that the before and after takes start from the same state. If the take passes, upload it (see [publishing.md](publishing.md)) and show the local MP4s, clickable script snapshot links and the PR link to the user.

If a file exceeds 10 MB, shorten the scenario first. Adjusting conversion quality with the lower-level converter is secondary. Do not silently raise the size budget because the applicable GitHub limit depends on the repository's plan and the uploader's access.

## Accessibility observations

Opt in per scenario:

```ts
export const presentation: ScenarioPresentation = {
  accessibility: true,
  change: {
    kind: "Fix",
    title: "Move a block with the keyboard",
    description: "Follow keyboard commands and movement announcements.",
  },
};
```

Set `presentation.accessibility: true` to show navigation keys and shortcuts. Ordinary character typing, spaces typed into editable fields, and input originating in password fields or `[data-private]` containers are excluded. Command history resets on navigation or presentation reset.

Also set `presentation.showAnnouncements: true` to display observed live-region text. This captures DOM text, not actual screen-reader audio. Feedback remains available when the step note is hidden. The recorder preserves application focus and native focus styling; it adds no focus outline.

Use `pressKey({ key: 'Tab' })` and `pressKey({ key: 'Enter', settleMs: 800 })` for real keyboard events with readable pacing. Long announcements and older history may truncate, so verify the relevant evidence in the finished take.

### Reuse a scenario with or without a11y feedback

Pass `--a11y on` or `--a11y off` to `prepare-demo.ts` for candidate, preview, or validate mode, or to `record-demo.ts`. `on` enables the integrated feedback, key history, and observed announcement captions; `off` disables the entire a11y presentation and observer. Omitting the flag preserves `presentation.accessibility` and `presentation.showAnnouncements`. These options do not change application accessibility or the walkthrough script. Use different take labels to keep each result reviewable. The candidate manifest records the override, cursor timing, click pauses, and viewport alongside the unchanged scenario snapshot.

```sh
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts candidate --scenario /tmp/demo.ts --base-url http://localhost:4502 --a11y on --label demo-a11y
node .agents/skills/record-pr-demo/scripts/prepare-demo.ts candidate --scenario /tmp/demo.ts --base-url http://localhost:4502 --a11y off --label demo-clean
```

### Capture resolution and encoding

The canvas fits the initial viewport at 1:1 scale, plus the sidebar and the window frame: a 900×520 viewport gives a 1254×642 video, and the default 1440×900 one gives 1794×1022. GitHub shows a video at about 830 pixels wide, so a smaller viewport gives larger text. The canvas stays fixed while the window is resized. `presentation.canvas` overrides it and can scale the page to fit.

The MP4 converter uses H.264 CRF 18 to preserve detail through conversion. The existing 10 MB review/upload budget still applies.

The Chromium recorder streams PNG frames into a temporary FFV1 `.mkv` without writing individual images. Idle frames repeat at 25 fps to preserve presentation timing. The MP4 conversion is the only lossy encode; successful packaging deletes the intermediate. Lossless intermediates use more temporary disk space and CPU than the final MP4.
