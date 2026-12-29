# Shared recording chrome

Validation, preview and recording mount the same browser component: [WindowChrome/index.ts](../scripts/WindowChrome/index.ts). It owns the layout, the styles and the animation. Scenarios supply content and interactions; do not recreate the chrome or add CSS in a scenario.

## Required scenario metadata

Every scenario must export `presentation`; missing metadata or `presentation: false` fails before the browser starts.

```ts
export const presentation = {
  change: {
    kind: "Feature", // 'Feature', 'Fix', or 'Bug' for a before recording
    title: "After: comments in the margin",
    description: "Each comment is next to its text.",
  },
  // Optional: `canvas`, with even dimensions of at least 800×600.
  accessibility: false,
  showAnnouncements: false,
};
```

`--viewport` sets the size of the page, and the canvas fits it. See [capture resolution and encoding](recording.md#capture-resolution-and-encoding).

The window header automatically displays the current application viewport dimensions and updates them during resizing.

## Step sidebar

The sidebar is the only annotation layout. For a known sequence viewers may need to reference, declare `annotationSteps`:

```ts
const steps = [
  { title: "Bob indents Food", body: "At the same time, Bob indents Food." },
  {
    title: "Two lists",
    body: "Food is at one level for Bob, and at another for Ana.",
    kind: "Bug",
  },
];

export const presentation = {
  annotationSteps: steps,
  change: {
    kind: "Bug",
    title: "Before: two people indent a list",
    description: "After they sync, Ana and Bob see two different lists.",
  },
};

// After asserting the visible failure:
await showAnnotation({ ...steps[1], index: 2, total: steps.length });
```

Each step accepts `title`, `body`, and optional `kind: 'Bug'`. Titles remain required by `showAnnotation`; the sidebar displays body text and optional Bug markers. Reuse the declared entry when calling `showAnnotation`: its body, one-based index, and total must match the list. Use a step's `kind` to identify a demonstrated failure, not a setup or navigation action. The scenario's `change.kind` describes the whole walkthrough: Bug for before, Fix for after, or Feature for a feature demonstration.

The renderer handles layout, styling, step indicators, and scrolling. Scripts should advance the current step through `showAnnotation`, rather than manipulating the sidebar DOM or scroll position.

Without declared steps, `showAnnotation` displays the current note in the sidebar. Hiding annotations leaves the overview and enabled accessibility feedback visible. Keyboard history and announcement captions appear at the bottom of the sidebar.

## URL bar

The window header shows the live application URL, including its query string and hash. It follows document navigation and History API changes, including browser Back. It is read-only and does not change the application's URL. Credentials in URLs are omitted; non-web content shows only its protocol.

## History buttons

Back and Forward in the window header navigate the application's own frame history. Buttons disable when that direction is unavailable. Scenarios use `await click(chrome.back)` and `await click(chrome.forward)` so the cursor visibly clicks the controls. They share the standard cursor movement, dwell and click feedback.

## Presentation helpers

- `showAnnotation({ title, body, index = 1, total = 1 })` replaces the step note. Pagination is one-based; the change title and description stay constant.
- `hideAnnotation()` clears the step note while preserving the change description and any enabled accessibility feedback.
- `resizeWindow({ width, height, duration = 1000 })` animates the actual iframe viewport. Await it before another resize. Dimensions must be positive integers up to 7680×4320. Use it only when responsive reflow is part of the story.
- `page` scopes navigation, locators, and evaluation to the application iframe; input devices, context, and page events belong to the containing recording page. `page.addInitScript` installs context-wide scripts for subsequent navigations. `page.goBack()` and `page.goForward()` are unsupported because browser history is shared with the wrapper.

A mismatched declared step is rejected without replacing the previous note. The sidebar scrolls to keep the active step visible. Supplied content is inserted as text, not markup.

The component handles progress, transitions, reduced motion, and feedback visibility. Validation and screenshot preview apply presentation updates immediately. Inspect the final MP4 for legibility and pacing; do not duplicate the renderer's visual rules in scenario instructions.

For scenario examples, gesture requirements, and optional accessibility observations, see [recording.md](recording.md).

## Capture architecture

The recorder captures one browser page containing the chrome and a live application iframe. A locally intercepted wrapper URL uses the application's origin. Application security headers remain intact; applications that prohibit framing cannot be recorded with this tool.

Resizing changes the iframe's CSS dimensions, so responsive breakpoints run at their real widths. The component scales the surrounding window uniformly to fit the composition. There is no screenshot relay or second app browser context.

`ready()` and final screenshots wait for the composed page to render. Layout is shared across modes, but network requests, application animations, browser scheduling, and encoded bytes are not deterministic. Use assertions and repeatable starting data as described in [recording.md](recording.md).

## Refresh feedback

`await page.reload()` is a lower-level harness capability that reloads only the application iframe and reports loading, success, or failure in the chrome. Navigation and HTTP errors propagate to the scenario. Await a reload before starting another. Feature walkthroughs click `chrome.refresh` when demonstrating refresh; see the [gesture contract](recording.md#gesture-based-interactions).

The **Refresh frame** button sits between Forward and the URL bar. It stays visible and dim when idle, spins while the app reloads, and returns to the same dim icon afterward. Scenarios can click it with `await click(chrome.refresh)`. Application-initiated navigations are not labeled as recorder refreshes.
