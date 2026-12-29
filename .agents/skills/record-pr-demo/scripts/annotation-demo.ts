import type { Annotation } from "./WindowChrome/sidebar.ts";

/** What a scenario passes to showAnnotation; pagination defaults to 1 of 1. */
export interface AnnotationInput {
  body: string;
  index?: number;
  title: string;
  total?: number;
}

export interface AnnotationTarget {
  clearAnnotation: () => Promise<unknown>;
  setAnnotation: (annotation: Annotation) => Promise<unknown>;
}

export interface AnnotationInteraction {
  hideAnnotation: () => Promise<void>;
  markReady: () => void;
  showAnnotation: (options: AnnotationInput) => Promise<void>;
}

export function createAnnotationInteraction({
  presentation,
}: {
  presentation: AnnotationTarget | undefined;
}): AnnotationInteraction {
  if (!presentation) throw new Error("Annotations require recording chrome");
  let hasUsedAnnotations = false;
  let isAnnotationVisible = false;
  let isReady = false;
  let hasOpeningAnnotation = false;
  const openingAnnotationError =
    "Show an initial annotation before ready() when using annotations.";
  return {
    markReady: () => {
      if (hasUsedAnnotations && !isAnnotationVisible)
        throw new Error(openingAnnotationError);
      hasOpeningAnnotation = isAnnotationVisible;
      isReady = true;
    },
    hideAnnotation: async () => {
      await presentation.clearAnnotation();
      isAnnotationVisible = false;
    },
    showAnnotation: async (options) => {
      // Scenario authors may pass untyped values, so keep the runtime checks.
      const value: unknown = options;
      if (!value || typeof value !== "object") {
        throw new Error("Annotations require title and body");
      }
      if (["type", "position", "width"].some((key) => key in value)) {
        throw new Error(
          "Annotations always use the sidebar; remove type, position, and width",
        );
      }
      if (isReady && !hasOpeningAnnotation)
        throw new Error(openingAnnotationError);
      const { body, index = 1, total = 1, title } = options;
      await presentation.setAnnotation({ body, index, total, title });
      hasUsedAnnotations = true;
      isAnnotationVisible = true;
    },
  };
}
