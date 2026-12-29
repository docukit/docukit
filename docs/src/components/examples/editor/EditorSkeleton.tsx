"use client";

// Nothing here may import Lexical, DocNode or DocSync: the home shows it before
// it downloads them.
import type React from "react";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Heading1,
  Italic,
  Redo2,
  Underline,
  Undo2,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { MultiClientLayout } from "../utils/MultiClientLayout";

function EditorSkeletonDivider() {
  return <div className="bg-fd-border mx-0.5 h-5 w-px shrink-0" />;
}

function EditorSkeletonToolbarButton({
  children,
  disabled = false,
}: {
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      className={cn(
        "flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors duration-150",
        disabled
          ? "text-fd-muted-foreground/50 cursor-not-allowed"
          : "text-fd-muted-foreground hover:bg-fd-accent hover:text-fd-accent-foreground",
      )}
    >
      {children}
    </button>
  );
}

export function EditorSkeletonToolbar() {
  return (
    <div
      aria-hidden="true"
      className="border-fd-border bg-fd-secondary flex h-10 flex-nowrap items-center gap-0.5 overflow-x-auto border-b px-1.5 py-1"
    >
      <EditorSkeletonToolbarButton disabled>
        <Undo2 size={16} />
      </EditorSkeletonToolbarButton>
      <EditorSkeletonToolbarButton disabled>
        <Redo2 size={16} />
      </EditorSkeletonToolbarButton>

      <EditorSkeletonDivider />

      <EditorSkeletonToolbarButton>
        <Heading1 size={16} />
      </EditorSkeletonToolbarButton>

      <EditorSkeletonDivider />

      <EditorSkeletonToolbarButton>
        <Bold size={16} />
      </EditorSkeletonToolbarButton>
      <EditorSkeletonToolbarButton>
        <Italic size={16} />
      </EditorSkeletonToolbarButton>
      <EditorSkeletonToolbarButton>
        <Underline size={16} />
      </EditorSkeletonToolbarButton>

      <EditorSkeletonDivider />

      <EditorSkeletonToolbarButton>
        <AlignLeft size={16} />
      </EditorSkeletonToolbarButton>
      <EditorSkeletonToolbarButton>
        <AlignCenter size={16} />
      </EditorSkeletonToolbarButton>
      <EditorSkeletonToolbarButton>
        <AlignRight size={16} />
      </EditorSkeletonToolbarButton>
    </div>
  );
}

function EditorSkeletonBody() {
  return (
    <div className="min-h-100 px-6 py-4">
      <div className="bg-fd-muted mb-3 h-4 w-24 animate-pulse rounded [animation-duration:1s]" />
      <div className="bg-fd-muted mb-3 h-4 w-11/12 animate-pulse rounded [animation-duration:1s]" />
      <div className="bg-fd-muted mb-3 h-4 w-4/5 animate-pulse rounded [animation-duration:1s]" />
      <div className="bg-fd-muted h-4 w-2/3 animate-pulse rounded [animation-duration:1s]" />
    </div>
  );
}

export function EditorSkeletonOverlay() {
  return (
    <div
      className="docs-editor-skeleton-overlay bg-fd-background pointer-events-none absolute inset-x-0 top-10 bottom-0 z-10"
      aria-hidden="true"
    >
      <EditorSkeletonBody />
    </div>
  );
}

function EditorLoadingPanel() {
  return (
    <EditorPanelFrame ariaLabel="Loading editor" isLoading>
      <EditorSkeletonToolbar />
      <div className="min-h-100" />
      <EditorSkeletonOverlay />
    </EditorPanelFrame>
  );
}

export function EditorPanelFrame({
  children,
  ariaLabel,
  isLoading,
}: {
  children: React.ReactNode;
  ariaLabel?: string;
  isLoading?: boolean;
}) {
  return (
    <div
      className="border-fd-border bg-fd-background relative overflow-hidden rounded-lg border shadow-sm"
      aria-label={ariaLabel}
      data-editor-loading={isLoading ? "true" : undefined}
    >
      {children}
    </div>
  );
}

export function EditorExampleLoading({
  className,
  hasDocIdControl = false,
}: {
  className?: string;
  /** Keeps its place, so that nothing moves when it appears. */
  hasDocIdControl?: boolean;
}) {
  return (
    <div className={cn("w-full", className)}>
      {hasDocIdControl && <div className="mb-4 h-8" />}
      <MultiClientLayout
        referenceClient={undefined}
        otherTabClient={undefined}
        otherDeviceClient={undefined}
      >
        {() => <EditorLoadingPanel />}
      </MultiClientLayout>
    </div>
  );
}
