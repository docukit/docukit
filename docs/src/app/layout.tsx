import "@/app/global.css";
import { Analytics } from "@vercel/analytics/react";
import { Banner } from "fumadocs-ui/components/banner";
import type { Metadata } from "next";
import { env } from "@/env";
import { createMetadata, SITE_URL } from "@/lib/metadata";

const canaryCommit = env.NEXT_PUBLIC_DOCS_CANARY;

export const metadata: Metadata = {
  // For the pages that do not set their own, such as the 404.
  ...createMetadata({
    title: { default: "DocuKit", template: "%s | DocuKit" },
    description: "Real-time collaborative tools for modern developers.",
  }),
  // Social networks need the full address of an image.
  metadataBase: new URL(SITE_URL),
  icons: { icon: "/favicon.svg", apple: "/apple-touch-icon.png" },
  // The canary site repeats the stable docs: keep it out of search results.
  ...(canaryCommit ? { robots: { index: false, follow: false } } : {}),
};

export default function Layout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        {canaryCommit && (
          <Banner className="bg-amber-600 text-white">
            <span>
              Canary docs, from commit{" "}
              <a
                href={`https://github.com/docukit/docukit/commit/${canaryCommit}`}
                className="font-mono underline"
              >
                {canaryCommit.slice(0, 7)}
              </a>
              . Install with <code>@canary</code>, or read the{" "}
              <a href="https://docukit.dev" className="underline">
                stable docs
              </a>
              .
            </span>
          </Banner>
        )}
        <Analytics />
        {children}
      </body>
    </html>
  );
}
