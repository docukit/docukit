"use client";

import { useState, useEffect } from "react";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

// Hybrid component for mobile/desktop support
// Mobile devices don't have hover, so we use Popover (click-based) instead of HoverCard
// See: https://github.com/shadcn-ui/ui/issues/2402
function ClickableHoverCard({
  children,
  content,
}: {
  children: React.ReactNode;
  content: React.ReactNode;
}) {
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    // Check if device is mobile/touch-enabled
    const checkMobile = () => {
      setIsMobile(
        "ontouchstart" in window ||
          navigator.maxTouchPoints > 0 ||
          window.matchMedia("(max-width: 768px)").matches,
      );
    };

    checkMobile();
    window.addEventListener("resize", checkMobile);
    return () => window.removeEventListener("resize", checkMobile);
  }, []);

  // Use Popover for mobile (click-based), HoverCard for desktop (hover-based)
  const sharedClassName =
    "inline cursor-help border-none bg-transparent p-0 font-inherit text-inherit text-left underline decoration-dotted";

  if (isMobile) {
    return (
      <Popover>
        <PopoverTrigger asChild>
          <button className={sharedClassName}>{children}</button>
        </PopoverTrigger>
        <PopoverContent className="w-80">{content}</PopoverContent>
      </Popover>
    );
  }

  return (
    <HoverCard openDelay={200} closeDelay={100}>
      <HoverCardTrigger asChild>
        <span className={sharedClassName}>{children}</span>
      </HoverCardTrigger>
      <HoverCardContent className="w-80">{content}</HoverCardContent>
    </HoverCard>
  );
}

export function TypeFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">How copies sync</h4>
          <p className="text-sm">
            With <code>ordered()</code>, a server puts the changes of all users
            in one order, and every copy applies them directly, without
            transforming them. It needs a server, and in exchange documents keep
            less metadata. With <code>crdt()</code>, copies apply the changes of
            the others in any order and all end the same, with or without a
            server, like Yjs.
          </p>
        </div>
      }
    >
      Type
    </ClickableHoverCard>
  );
}

export function SyncBackendFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Backend Infrastructure</h4>
          <p className="text-sm">
            You can think of DocNode as an alternative to Yjs. On the other
            hand, DocSync would be to DocNode what{" "}
            <a
              href="https://tiptap.dev/docs/hocuspocus/introduction"
              className="text-blue-600 hover:underline"
            >
              Hocuspocus
            </a>{" "}
            is to Yjs.
          </p>
        </div>
      }
    >
      Sync / Backend solution
    </ClickableHoverCard>
  );
}

export function LicenseFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <p className="text-sm">
            Read our{" "}
            <a href="/license" className="text-blue-600 hover:underline">
              License page
            </a>
            .
          </p>
        </div>
      }
    >
      License
    </ClickableHoverCard>
  );
}

export function TypesOfNodesFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Data Structure Types</h4>
          <p className="text-sm">
            Binding a data structure to Yjs can be complicated, as there are
            many ways to do it and each data type has its peculiarities. In
            DocNode you can define different types of nodes, but the only thing
            that changes between them is their state. In everything else, they
            are instances of DocNode, a tree node.{" "}
            <a href="/docnode/nodes" className="text-blue-600 hover:underline">
              See more in Nodes
            </a>
            .
          </p>
        </div>
      }
    >
      Types of nodes
    </ClickableHoverCard>
  );
}

export function BundleSizeFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Client-Side Package Size</h4>
          <p className="text-sm">
            What your app downloads for the same job: a document, its text, undo
            and sync. All minified with esbuild 0.27, in a production build.
          </p>
          <ul className="text-sm">
            <li>
              <strong>
                <code>ordered()</code>
              </strong>
              : <code>Doc</code>, <code>ordered</code> and <code>text</code>.
            </li>
            <li>
              <strong>
                <code>crdt()</code>
              </strong>
              : <code>Doc</code>, <code>crdt</code> and <code>text</code>.
            </li>
            <li>
              <strong>Yjs 13</strong> (13.6.29): <code>Doc</code>,{" "}
              <code>Text</code>, <code>XmlFragment</code>,{" "}
              <code>XmlElement</code>, <code>UndoManager</code>,{" "}
              <code>applyUpdate</code>, <code>encodeStateAsUpdate</code> and{" "}
              <code>encodeStateVector</code>.
            </li>
            <li>
              <strong>Yjs 14</strong> (14.0.0-rc.29): the same, with{" "}
              <code>Node</code> in place of its three types.
            </li>
          </ul>
          <p className="text-sm">
            Your app downloads only the mode of DocNode that it uses.
          </p>
        </div>
      }
    >
      Bundle size (gzip)
    </ClickableHoverCard>
  );
}

export function LexicalBundleSizeFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Only the Binding</h4>
          <p className="text-sm">
            What the{" "}
            <a
              href="/docnode/lexical"
              className="text-blue-600 hover:underline"
            >
              Lexical binding
            </a>{" "}
            adds on top of the library in the row above. Lexical and React are
            not counted. <code>@lexical/yjs</code> is the stable binding, for
            Yjs 13. <code>@lexical/y</code> is the new experimental one, for Yjs
            14. Measured with Lexical 0.54.
          </p>
        </div>
      }
    >
      Lexical binding size (gzip)
    </ClickableHoverCard>
  );
}

export function TypeSafeSchemasFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">TypeScript Type Safety</h4>
          <p className="text-sm">
            DocNode provides <strong>full TypeScript type inference</strong>{" "}
            based on your node definitions, catching errors at compile time. In
            addition, DocNode comes with State Definitions out of the box that
            serialize to super compact JSON, making your documents even smaller.
          </p>
        </div>
      }
    >
      Type-safe node schemas
    </ClickableHoverCard>
  );
}

export function MoveOperationFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Native Move Support</h4>
          <p className="text-sm">
            In Yjs you can simulate moves with delete + insert, which can result
            in duplicate nodes. In DocNode a move is an operation of its own: if
            two people move the same node at the same time, it ends in one
            place, in both modes.
          </p>
        </div>
      }
    >
      Move operation
    </ClickableHoverCard>
  );
}

export function HardDeletesFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">True Deletion</h4>
          <p className="text-sm">
            CRDTs use soft deletes ("tombstones") to enable P2P sync, causing
            documents to grow forever. Accidentally paste 1000 paragraphs and
            delete them? A CRDT keeps that metadata permanently. With{" "}
            <code>ordered()</code>, the server allows true deletion, keeping
            documents lean.
          </p>
        </div>
      }
    >
      Hard deletes
    </ClickableHoverCard>
  );
}

export function P2PSupportFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Peer-to-Peer Networking</h4>
          <p className="text-sm">
            P2P comes with tradeoffs: larger documents and more complex
            algorithms. Use <code>crdt()</code> when copies sync without a
            server or stay apart for long, and <code>ordered()</code> when a
            server orders the changes.
          </p>
        </div>
      }
    >
      P2P support
    </ClickableHoverCard>
  );
}

export function SchemaNormalizationFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">
            Automatic Schema Enforcement
          </h4>
          <p className="text-sm">
            Want documents to always start with a heading? Limit consecutive
            bullets to five? DocNode's Normalizers let you define custom rules
            to enforce any structure automatically.{" "}
            <a
              href="/docnode/doc-lifecycle"
              className="text-blue-600 hover:underline"
            >
              Learn more
            </a>
            .
          </p>
        </div>
      }
    >
      Schema normalization
    </ClickableHoverCard>
  );
}

export function AutomaticBatchingFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Smart Operation Batching</h4>
          <p className="text-sm">
            DocNode{" "}
            <a href="/docnode/doc-lifecycle#batching">
              automatically batches operations
            </a>{" "}
            within the same synchronous execution context, reducing overhead and
            boosting performance. No manual transaction management needed.
          </p>
        </div>
      }
    >
      Automatic batching
    </ClickableHoverCard>
  );
}

export function NodeIDsPublicFeature() {
  return (
    <ClickableHoverCard
      content={
        <div className="prose prose-sm prose-a:text-inherit space-y-2">
          <h4 className="text-sm font-semibold">Stable Public IDs</h4>
          <p className="text-sm">
            Every DocNode has a <strong>public, stable ID</strong> perfect for
            references, deep linking, and external integrations. Yjs uses
            internal identifiers not meant for external use.
          </p>
        </div>
      }
    >
      Node IDs are public
    </ClickableHoverCard>
  );
}

// DocSync vs Hocuspocus

export function DocumentLibraryFeature() {
  return (
    <ClickableHoverCard
      content={
        <p className="text-sm">
          DocSync never looks inside your documents. The binding for DocNode is
          included. For any other library, you write a small one with{" "}
          <code>createDocBinding</code>.
        </p>
      }
    >
      Document library
    </ClickableHoverCard>
  );
}

export function ServerMemoryFeature() {
  return (
    <ClickableHoverCard
      content={
        <p className="text-sm">
          Hocuspocus keeps each document in the memory of the server while
          someone has it open. DocSync saves the changes in your database and
          passes them on, without keeping the document. It only builds one for a
          moment, when it compacts a long list of changes.
        </p>
      }
    >
      No open documents in server memory
    </ClickableHoverCard>
  );
}

export function SameOrderFeature() {
  return (
    <ClickableHoverCard
      content={
        <p className="text-sm">
          The DocSync server puts the changes in one order, the same for every
          client. That is why it also works with documents that are not CRDTs,
          such as the <code>ordered()</code> mode of DocNode. Hocuspocus does
          not need it, because Yjs merges changes that arrive in any order.
        </p>
      }
    >
      Same order of changes for everyone
    </ClickableHoverCard>
  );
}

export function LocalFirstFeature() {
  return (
    <ClickableHoverCard
      content={
        <p className="text-sm">
          The DocSync client saves documents and pending changes in IndexedDB,
          and syncs the tabs of a browser with each other. With Hocuspocus, you
          combine its provider with another one that saves the document in the
          browser.
        </p>
      }
    >
      Local-first out of the box
    </ClickableHoverCard>
  );
}

export function LocalDataPerUserFeature() {
  return (
    <ClickableHoverCard
      content={
        <p className="text-sm">
          DocSync gives each user their own IndexedDB database, so two accounts
          that use the same browser do not mix their data. In y-indexeddb, you
          choose the name of the database: if it is only the ID of the document,
          the accounts share it.
        </p>
      }
    >
      Local data separated by user
    </ClickableHoverCard>
  );
}
