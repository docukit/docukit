"use client";

import { useEffect, useState } from "react";
import { ordered } from "@docukit/docnode";
import {
  createLexicalDocNodeConfig,
  type Presence,
} from "@docukit/docnode-lexical";
import { cn } from "@/lib/cn";
import { createMultiClients } from "../utils/createMultiClients";
import { isValidDocId } from "../utils/docId";
import { MultiClientLayout } from "../utils/MultiClientLayout";
import { EditorPanel, type InitializeEditor } from "./EditorPanel";
import {
  EditorExampleLoading,
  EditorPanelFrame,
  EditorSkeletonOverlay,
  EditorSkeletonToolbar,
} from "./EditorSkeleton";

const USER_COLORS: Record<string, string> = {
  user1: "#3b82f6",
  user2: "#22c55e",
};

const useClients = createMultiClients([
  createLexicalDocNodeConfig({
    mode: ordered(),
    undoManager: { maxUndoSteps: 100 },
  }),
]);

function DocIdControl({
  docId,
  open,
  create,
}: {
  docId: string;
  open: (docId: string) => void;
  create: () => void;
}) {
  const [draftDocId, setDraftDocId] = useState(docId);
  const draftIsValid = isValidDocId(draftDocId);

  useEffect(() => {
    setDraftDocId(docId);
  }, [docId]);

  function updateDraft(value: string) {
    const nextDocId = value.trim().toLowerCase();
    setDraftDocId(nextDocId);
    if (isValidDocId(nextDocId)) open(nextDocId);
  }

  return (
    <div className="mx-auto mb-4 flex max-w-3xl items-center justify-center gap-2 px-2 sm:px-4">
      <label
        htmlFor="docsync-demo-doc-id"
        className="text-fd-muted-foreground text-xs font-medium tracking-wide uppercase"
      >
        Doc ID
      </label>
      <input
        id="docsync-demo-doc-id"
        data-testid="doc-id-input"
        value={draftDocId}
        onChange={(event) => updateDraft(event.target.value)}
        aria-invalid={!draftIsValid}
        className="border-fd-border bg-fd-background text-fd-foreground focus:border-fd-primary aria-invalid:border-destructive h-8 max-w-[32ch] min-w-0 flex-1 rounded-md border px-2.5 font-mono text-sm transition outline-none sm:w-[32ch] sm:flex-none"
      />
      <button
        type="button"
        data-testid="new-doc-button"
        onClick={create}
        className="border-fd-border text-fd-foreground hover:bg-fd-accent hover:text-fd-accent-foreground h-8 rounded-md border px-3 text-sm font-medium transition"
      >
        New
      </button>
      {!draftIsValid && (
        <p className="text-destructive text-xs md:w-38">
          Use a lowercase ULID.
        </p>
      )}
    </div>
  );
}

function EditorContent({
  clientId,
  userId,
  docId,
  createIfMissing,
  useDocHook,
  initializeEditor,
  usePresenceHook,
}: {
  clientId: string;
  initializeEditor?: InitializeEditor;
  userId: string;
  docId: string;
  createIfMissing: boolean;
  useDocHook: NonNullable<ReturnType<typeof useClients>>["useReferenceDoc"];
  usePresenceHook: NonNullable<
    ReturnType<typeof useClients>
  >["useReferencePresence"];
}) {
  const { status, fetchStatus, data, error } = useDocHook({
    type: "docnode-lexical",
    id: docId,
    createIfMissing,
  });
  const [presence, setPresence] = usePresenceHook({ docId });
  // `data` and `error` can coexist: a sync failure does not invalidate the doc
  // already loaded from local storage, so keep editing available and report the
  // failure next to it instead of replacing the editor with an error screen.
  if (data?.docId === docId && data.deleted) {
    return (
      <EditorPanelFrame>
        <p role="status" className="text-fd-muted-foreground px-6 py-4">
          Document deleted.
        </p>
      </EditorPanelFrame>
    );
  }
  const isReady = data?.docId === docId && !!data.doc;

  if (!isReady && status === "error") {
    return <div className="text-destructive">Error: {error.message}</div>;
  }

  if (!isReady && !createIfMissing) {
    const message =
      fetchStatus === "paused"
        ? "Connect to open this document."
        : status === "success" && fetchStatus === "idle"
          ? "Document not found."
          : undefined;
    if (message) {
      return (
        <EditorPanelFrame>
          <p role="status" className="text-fd-muted-foreground px-6 py-4">
            {message}
          </p>
        </EditorPanelFrame>
      );
    }
  }

  return (
    <EditorPanelFrame
      ariaLabel={isReady ? undefined : "Loading editor"}
      isLoading={!isReady}
    >
      {status === "error" ? (
        <div
          data-testid="query-error"
          className="text-destructive px-2 py-1 text-sm"
        >
          {error.message}
        </div>
      ) : null}
      {isReady ? (
        <EditorPanel
          key={`${clientId}:${docId}`}
          doc={data.doc}
          clientId={clientId}
          initializeEditor={
            clientId === "reference" ? initializeEditor : undefined
          }
          presence={presence as Presence}
          setPresence={setPresence}
          user={{ name: userId, color: USER_COLORS[userId] ?? "#888888" }}
        />
      ) : (
        <>
          <EditorSkeletonToolbar />
          <div className="min-h-100" />
        </>
      )}
      <EditorSkeletonOverlay />
    </EditorPanelFrame>
  );
}

export function EditorExample({
  docId,
  createIfMissing = true,
  initializeEditor,
  docIdControls,
  className,
}: {
  docId: string;
  createIfMissing?: boolean;
  initializeEditor?: InitializeEditor;
  docIdControls?: { open: (docId: string) => void; create: () => void };
  className?: string;
}) {
  const clients = useClients();
  if (!clients) {
    return (
      <EditorExampleLoading
        className={className}
        hasDocIdControl={docIdControls !== undefined}
      />
    );
  }
  return (
    <div className={cn("w-full", className)}>
      {docIdControls && <DocIdControl docId={docId} {...docIdControls} />}
      <MultiClientLayout
        referenceClient={clients.referenceClient}
        otherTabClient={clients.otherTabClient}
        otherDeviceClient={clients.otherDeviceClient}
      >
        {(clientId, userId, meta) => {
          if (clientId === "reference") {
            return (
              <EditorContent
                clientId={clientId}
                initializeEditor={
                  meta.instance === "primary" ? initializeEditor : undefined
                }
                userId={userId}
                docId={docId}
                createIfMissing={createIfMissing}
                useDocHook={clients.useReferenceDoc}
                usePresenceHook={clients.useReferencePresence}
              />
            );
          }

          if (clientId === "otherTab") {
            return (
              <EditorContent
                clientId={clientId}
                userId={userId}
                docId={docId}
                createIfMissing={createIfMissing}
                useDocHook={clients.useOtherTabDoc}
                usePresenceHook={clients.useOtherTabPresence}
              />
            );
          }

          return (
            <EditorContent
              clientId={clientId}
              userId={userId}
              docId={docId}
              createIfMissing={createIfMissing}
              useDocHook={clients.useOtherDeviceDoc}
              usePresenceHook={clients.useOtherDevicePresence}
            />
          );
        }}
      </MultiClientLayout>
    </div>
  );
}
