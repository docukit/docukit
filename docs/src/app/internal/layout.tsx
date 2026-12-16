import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import { Banner } from "fumadocs-ui/components/banner";
import { baseOptions } from "@/lib/layout.shared";
import { internalSource } from "@/lib/source";
import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";

// Internal reports are for the maintainers: keep them out of search results.
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function Layout({ children }: LayoutProps<"/internal">) {
  return (
    <RootProvider theme={{ ...baseOptions }}>
      <Banner className="bg-fd-secondary text-fd-secondary-foreground">
        Internal: working notes for DocuKit&apos;s maintainers, not
        documentation.
      </Banner>
      <DocsLayout
        tree={internalSource.pageTree}
        {...baseOptions}
        sidebar={{ collapsible: false }}
      >
        {children}
      </DocsLayout>
    </RootProvider>
  );
}
