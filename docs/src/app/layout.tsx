import "@/app/global.css";
import { Analytics } from "@vercel/analytics/react";
import { Banner } from "fumadocs-ui/components/banner";
import type { Metadata } from "next";
import { Suspense } from "react";
import { env } from "@/env";
import PostHogPageView from "./PostHogPageView";

const canaryCommit = env.NEXT_PUBLIC_DOCS_CANARY;

export const metadata: Metadata = {
  // Social networks need the full address of an image.
  metadataBase: new URL("https://docukit.dev"),
  icons: { icon: "/favicon.svg" },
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
        <Suspense fallback={null}>
          <PostHogPageView />
        </Suspense>
        <Analytics />
        {children}
      </body>
    </html>
  );
}
