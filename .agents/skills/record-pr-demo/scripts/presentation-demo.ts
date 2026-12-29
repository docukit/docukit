/// <reference types="node" />

import type { Frame, Locator, Page, Response, Route } from "@playwright/test";

import type * as WindowChromeModule from "./WindowChrome/index.ts";
import type {
  AccessibilityState,
  DemoChrome,
  RefreshStateUpdate,
  Size,
  Theme,
  ViewportAnimation,
} from "./WindowChrome/index.ts";
import type * as SidebarModule from "./WindowChrome/sidebar.ts";
import type {
  Annotation,
  AnnotationSidebar,
  AnnotationStep,
  ChangeMetadata,
} from "./WindowChrome/sidebar.ts";
import { readBrowserModule } from "./browser-module.ts";

declare global {
  interface Window {
    __stopDemoAccessibility?: () => void;
    demoAccessibilityListener?: (event: MessageEvent<unknown>) => void;
    demoChrome?: DemoChrome;
    demoModules?: {
      chrome: typeof WindowChromeModule;
      sidebar: typeof SidebarModule;
    };
    demoSidebar?: AnnotationSidebar;
    refreshDemoApplication?: () => Promise<unknown>;
    stopDemoHistory?: () => void;
  }
}

/** Recording chrome settings a scenario exports as `presentation`. */
export interface PresentationOptions {
  accessibility?: boolean;
  annotationSteps?: AnnotationStep[];
  canvas?: Size;
  change: ChangeMetadata;
  showAnnouncements?: boolean;
  theme?: Theme;
}

export interface PresentationChromeControls {
  back: Locator;
  forward: Locator;
  refresh: Locator;
}

export interface Presentation {
  /** The application frame, presented with the Page API of the recording page. */
  appPage: Page;
  chrome: PresentationChromeControls;
  clearAnnotation: () => Promise<void>;
  flush: () => Promise<void>;
  page: Page;
  resizeWindow: (options: ViewportAnimation) => Promise<void>;
  setAnnotation: (value: Annotation) => Promise<void>;
  startedAt: number;
  stop: () => Promise<void>;
}

type ChromeCall =
  | { method: "animateViewport"; value: ViewportAnimation }
  | { method: "setAnnotation"; value: Annotation | null }
  | { method: "setRefreshState"; value: RefreshStateUpdate }
  | { method: "setURL"; value: string };

/** Mounts the live application inside the same browser page that records the chrome. */
export async function createPresentation({
  page: stage,
  options,
  viewport,
  baseURL,
  pauseScale,
  startedAt = performance.now(),
}: {
  baseURL: string;
  options: PresentationOptions;
  page: Page;
  pauseScale: number;
  startedAt?: number;
  viewport: Size;
}): Promise<Presentation> {
  const wrapperURL = new URL("/__pr_demo_chrome__", baseURL).href;
  const wrapper = (route: Route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html><head><meta charset="utf-8"><title>Demo recording</title><style>body{margin:0}</style></head><body><div id="demo-stage"></div></body></html>',
    });
  if (options.accessibility) {
    const observerSource = await readBrowserModule(
      new URL("./accessibility-demo.ts", import.meta.url),
    );
    await stage.context().addInitScript({
      content: `${observerSource.replace("export function", "function")}
      if (window.name === 'pr-demo-app' && window.parent !== window) {
        window.__stopDemoAccessibility = observeAccessibility({ report: state => window.parent.postMessage({ type: 'pr-demo-accessibility', state }, '*') })
      }`,
    });
  }
  await stage.route(wrapperURL, wrapper);
  try {
    await stage.goto(wrapperURL);
    const moduleURL = async (file: string) =>
      `data:text/javascript;base64,${Buffer.from(
        await readBrowserModule(new URL(file, import.meta.url)),
      ).toString("base64")}`;
    // Vitest rewrites every import() in the modules it loads, including one
    // inside a callback that Playwright serializes into the page, where the
    // rewritten helper does not exist. A string expression keeps the page's
    // native import() under any runner.
    await stage.evaluate(
      `Promise.all([import(${JSON.stringify(
        await moduleURL("./WindowChrome/index.ts"),
      )}), import(${JSON.stringify(
        await moduleURL("./WindowChrome/sidebar.ts"),
      )})]).then(([chrome, sidebar]) => { window.demoModules = { chrome, sidebar } })`,
    );
    await stage.evaluate(
      ({ options, viewport, shouldAnimateAnnotations }) => {
        const modules = window.demoModules;
        if (!modules) throw new Error("Recording chrome modules did not load");
        const { mountDemoChrome, bindDemoHistory } = modules.chrome;
        const root = document.querySelector<HTMLElement>("#demo-stage");
        if (!root) throw new Error("Recording stage is missing");
        const app = document.createElement("iframe");
        const chrome = mountDemoChrome({
          ...options,
          onNavigate: (direction) => app.contentWindow?.history.go(direction),
          onRefresh: () => window.refreshDemoApplication?.(),
          root,
          viewport,
          shouldAnimateFeedback: shouldAnimateAnnotations,
        });
        window.demoChrome = chrome;
        app.setAttribute("data-pr-demo-app", "");
        app.name = "pr-demo-app";
        app.title = "Application under review";
        app.slot = "content";
        if (options.accessibility) {
          window.demoAccessibilityListener = (event) => {
            // Messages from another window are untyped; match the observer's shape.
            const data = event.data as {
              state?: AccessibilityState;
              type?: unknown;
            } | null;
            if (
              event.source === app.contentWindow &&
              data?.type === "pr-demo-accessibility" &&
              data.state
            ) {
              chrome.setAccessibilityState(data.state);
            }
          };
          window.addEventListener("message", window.demoAccessibilityListener);
        }
        window.stopDemoHistory = bindDemoHistory({ app, chrome });
        root.append(app);
        const { mountAnnotationSidebar } = modules.sidebar;
        window.demoSidebar = mountAnnotationSidebar({
          root,
          change: options.change,
          steps: options.annotationSteps,
          shouldAnimate: shouldAnimateAnnotations,
        });
      },
      { options, viewport, shouldAnimateAnnotations: pauseScale > 0 },
    );

    const handle = await stage.locator("[data-pr-demo-app]").elementHandle();
    if (!handle) throw new Error("Could not mount the application iframe");
    const frame = await handle.contentFrame();
    await handle.dispose();
    if (!frame) throw new Error("Could not mount the application iframe");
    const call = (request: ChromeCall) =>
      stage.evaluate(async (request) => {
        if (request.method === "setAnnotation") {
          if (!window.demoSidebar)
            throw new Error("Annotation sidebar is not mounted");
          window.demoSidebar.setAnnotation(request.value);
          return;
        }
        const chrome = window.demoChrome;
        if (!chrome) throw new Error("Recording chrome is not mounted");
        if (request.method === "animateViewport") {
          await chrome.animateViewport(request.value);
        } else if (request.method === "setRefreshState") {
          chrome.setRefreshState(request.value);
        } else {
          chrome.setURL(request.value);
        }
      }, request);
    const onAppNavigation = (navigatedFrame: Frame) => {
      if (navigatedFrame === frame) {
        void call({ method: "setURL", value: frame.url() }).catch(() => {
          // Navigation can invalidate a cosmetic URL update; the frame binding also syncs it.
        });
      }
    };
    stage.on("framenavigated", onAppNavigation);
    await call({ method: "setURL", value: frame.url() });
    let currentViewport = { ...viewport };
    let isResizing = false;
    let isRefreshing = false;
    const resizeWindow = async ({
      width,
      height,
      duration = 1000,
    }: ViewportAnimation) => {
      if (isResizing)
        throw new Error(
          "Await the previous resizeWindow before starting another",
        );
      isResizing = true;
      try {
        await call({
          method: "animateViewport",
          value: { width, height, duration: duration * pauseScale },
        });
        currentViewport = { width, height };
      } finally {
        isResizing = false;
      }
    };
    const reload = async (
      options?: Parameters<Frame["waitForNavigation"]>[0],
    ): Promise<Response | null> => {
      if (isRefreshing)
        throw new Error(
          "Await the previous page.reload() before refreshing again",
        );
      isRefreshing = true;
      try {
        await call({
          method: "setRefreshState",
          value: { state: "refreshing" },
        });
        await stage.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        const started = performance.now();
        const [response] = await Promise.all([
          frame.waitForNavigation(options),
          frame.evaluate(() => location.reload()),
        ]);
        if (response && response.status() >= 400)
          throw new Error(`Refresh failed: HTTP ${response.status()}`);
        await stage.waitForTimeout(
          Math.max(0, 300 * pauseScale - (performance.now() - started)),
        );
        await call({
          method: "setRefreshState",
          value: { state: "refreshed" },
        });
        return response;
      } catch (error) {
        await call({
          method: "setRefreshState",
          value: { state: "failed" },
        }).catch(() => {});
        throw error;
      } finally {
        isRefreshing = false;
      }
    };
    // Keep locators, navigation and evaluation in the real app frame. Input devices,
    // request events and context-wide init scripts belong to the containing page.
    const appFrame = new Proxy(frame, {
      get(target, property) {
        if (property === "viewportSize") return () => ({ ...currentViewport });
        if (property === "setViewportSize")
          return (value: Size) => resizeWindow({ ...value, duration: 0 });
        if (property === "reload") return reload;
        if (property === "goBack" || property === "goForward")
          return () =>
            Promise.reject(
              new Error(
                `${property} is not supported in presentation mode; use await click(chrome.${property === "goBack" ? "back" : "forward"})`,
              ),
            );
        if (property === "addInitScript")
          return stage.context().addInitScript.bind(stage.context());
        const owner: object = property in target ? target : stage;
        const value: unknown = Reflect.get(owner, property);
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(owner)
          : value;
      },
    });
    // The proxy forwards everything a Frame lacks to the recording Page.
    const appPage = appFrame as unknown as Page;
    const refreshBinding = await stage.exposeFunction(
      "refreshDemoApplication",
      () => appPage.reload(),
    );
    return {
      page: stage,
      appPage,
      chrome: {
        back: stage.getByRole("button", { name: "Back", exact: true }),
        forward: stage.getByRole("button", { name: "Forward", exact: true }),
        refresh: stage.getByRole("button", {
          name: "Refresh frame",
          exact: true,
        }),
      },
      startedAt,
      resizeWindow,
      setAnnotation: (value) => call({ method: "setAnnotation", value }),
      clearAnnotation: () => call({ method: "setAnnotation", value: null }),
      flush: () =>
        stage.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        ),
      stop: async () => {
        stage.off("framenavigated", onAppNavigation);
        await refreshBinding.dispose();
        await stage.evaluate(() => {
          window.stopDemoHistory?.();
          window.demoSidebar?.destroy();
        });
        if (options.accessibility) {
          await frame
            .evaluate(() => window.__stopDemoAccessibility?.())
            .catch(() => {});
          await stage.evaluate(() => {
            if (window.demoAccessibilityListener)
              window.removeEventListener(
                "message",
                window.demoAccessibilityListener,
              );
            delete window.demoAccessibilityListener;
          });
        }
        await stage.unroute(wrapperURL, wrapper);
      },
    };
  } catch (error) {
    await stage.unroute(wrapperURL, wrapper);
    throw error;
  }
}
