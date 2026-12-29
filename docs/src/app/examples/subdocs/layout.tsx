import { sitePageMetadata } from "@/lib/metadata";

// The page is a client component, and those cannot export metadata.
export const metadata = sitePageMetadata("/examples/subdocs");

export default function Layout({ children }: LayoutProps<"/examples/subdocs">) {
  return children;
}
