"use client";

import type React from "react";
import Link from "next/link";
import { Suspense } from "react";
import {
  SubdocsExample,
  SubdocsExampleLoading,
} from "@/components/examples/subdocs/SubdocsExample";
import { useDocId } from "@/components/examples/utils/useDocId";

function SubdocsPageShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="px-4 py-6 md:px-6">
      <h1 className="mb-2 text-2xl font-semibold tracking-tight">
        Subdocs Example
      </h1>
      <div className="text-fd-muted-foreground mb-6 max-w-3xl space-y-2 text-sm">
        <p>
          The tree is a document, and each of its rows opens another one. They
          load and sync separately, so an app can show a long list of pages
          without loading them all.{" "}
          <Link href="/docsync/subdocuments" className="underline">
            How it works
          </Link>
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Click a row: its document opens on the right. The gray code is the
            end of its ID, the same in the row and in the document.
          </li>
          <li>
            Move the mouse over a row to add (+) or delete (−) rows, in either
            document. The other two clients get the change.
          </li>
          <li>
            Click Online to disconnect a device, edit, and connect it again.
          </li>
        </ul>
      </div>
      {children}
    </main>
  );
}

function SubdocsPageContent() {
  const docId = useDocId("/examples/subdocs");

  if (!docId) {
    return (
      <SubdocsPageShell>
        <SubdocsExampleLoading />
      </SubdocsPageShell>
    );
  }

  return (
    <SubdocsPageShell>
      <SubdocsExample docId={docId} />
    </SubdocsPageShell>
  );
}

export default function Page() {
  return (
    <Suspense
      fallback={
        <SubdocsPageShell>
          <SubdocsExampleLoading />
        </SubdocsPageShell>
      }
    >
      <SubdocsPageContent />
    </Suspense>
  );
}
