import type { AccessibilityState } from "./WindowChrome/index.ts";

export interface ObserveAccessibilityOptions {
  /** The application window; defaults to the window running this code. */
  window?: Window;
  report: (state: AccessibilityState) => void;
}

// Recordings inject this file as a classic init script after turning its
// first exported function declaration into a plain one, so every helper must
// stay nested inside observeAccessibility.
/** Observes app events for a demo; these captions are DOM text, not screen-reader output. */
export function observeAccessibility({
  window: target = window,
  report,
}: ObserveAccessibilityOptions): () => void {
  const document = target.document;
  // The preview observes its iframe from the parent page. Use the frame's own
  // constructor so the observer belongs to the same realm as the nodes it
  // watches; TypeScript's Window type omits global constructors.
  const { MutationObserver } = target as Window & typeof globalThis;
  // Nodes can come from another realm, so `instanceof Element` is unreliable.
  const isElement = (node: Node): node is Element => node.nodeType === 1;
  let observer: MutationObserver | undefined;
  const regionSelector =
    '[aria-live], [role="status"], [role="alert"], [role="log"]';
  const normalize = (text: string | null) =>
    (text ?? "").replace(/\s+/g, " ").trim();
  const keys: Record<string, string> = {
    Tab: "Tab",
    Enter: "Enter",
    " ": "Space",
    Escape: "Esc",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Home: "Home",
    End: "End",
    PageUp: "Page Up",
    PageDown: "Page Down",
    Backspace: "Backspace",
    Delete: "Delete",
  };
  const keydown = (event: KeyboardEvent) => {
    // Path entries may be windows, documents or shadow roots, which lack these methods.
    const eventPath: Array<
      EventTarget & Partial<Pick<Element, "matches" | "closest">>
    > = event.composedPath();
    const origin = eventPath[0];
    if (
      eventPath.some((element) =>
        element.matches?.('input[type="password"], [data-private]'),
      )
    )
      return;
    const key =
      keys[event.key] ??
      ((event.ctrlKey || event.metaKey || event.altKey) &&
      /^[a-z0-9]$/i.test(event.key)
        ? event.key.toUpperCase()
        : undefined);
    if (!key || !event.isTrusted) return;
    if (
      event.key === " " &&
      origin?.closest?.(
        'input, textarea, [contenteditable]:not([contenteditable="false"])',
      )
    )
      return;
    report({
      key: [
        event.ctrlKey && "Ctrl",
        event.metaKey && "⌘",
        event.altKey && "Alt",
        event.shiftKey && "Shift",
        key,
      ]
        .filter(Boolean)
        .join(" + "),
    });
  };
  const captionRegion = (region: Element) => {
    if (!region.isConnected) return;
    for (
      let element: Element | null = region;
      element;
      element = element.parentElement
    ) {
      if (
        ("hidden" in element && element.hidden) ||
        element.getAttribute("aria-hidden") === "true" ||
        element.getAttribute("aria-busy") === "true"
      )
        return;
      const style = target.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") return;
    }
    const live = region.getAttribute("aria-live");
    if (
      live === "off" ||
      (!live &&
        !["status", "alert", "log"].includes(region.getAttribute("role") ?? ""))
    )
      return;
    const text = normalize(region.textContent);
    if (text) report({ announcement: text });
  };
  const start = () => {
    report({ reset: true });
    document.addEventListener("keydown", keydown, true);
    observer = new MutationObserver((records) => {
      const regions = new Set<Element>();
      for (const record of records) {
        const element = isElement(record.target)
          ? record.target
          : record.target.parentElement;
        const region = element?.closest(regionSelector);
        if (region) regions.add(region);
        if (record.type === "attributes" && element) {
          for (const nested of element.querySelectorAll(regionSelector))
            regions.add(nested);
        }
        for (const node of record.addedNodes) {
          if (!isElement(node)) continue;
          if (node.matches(regionSelector)) regions.add(node);
          for (const nested of node.querySelectorAll(regionSelector))
            regions.add(nested);
        }
      }
      for (const region of regions) captionRegion(region);
    });
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-busy", "aria-hidden", "aria-live", "hidden"],
    });
  };
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
  return () => {
    observer?.disconnect();
    document.removeEventListener("keydown", keydown, true);
    document.removeEventListener("DOMContentLoaded", start);
  };
}
