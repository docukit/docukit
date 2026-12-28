"use client";

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { EditorExampleLoading } from "./EditorSkeleton";

const HomeEditors = lazy(async () => {
  const { HomeEditors } = await import("./HomeEditors");
  return { default: HomeEditors };
});

/**
 * The editors need Lexical, DocNode and DocSync, more than half of the
 * JavaScript of the home. They download when the reader gets close to them.
 */
export function LazyHomeEditors() {
  const ref = useRef<HTMLDivElement>(null);
  const [isNear, setIsNear] = useState(false);

  useEffect(() => {
    if (!ref.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setIsNear(true);
        observer.disconnect();
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);

  const loading = <EditorExampleLoading hasDocIdControl />;
  return (
    <div ref={ref} data-testid="home-editors">
      {isNear ? (
        <Suspense fallback={loading}>
          <HomeEditors />
        </Suspense>
      ) : (
        loading
      )}
    </div>
  );
}
