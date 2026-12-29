import { sitePageMetadata } from "@/lib/metadata";

// The page is a client component, and those cannot export metadata.
export const metadata = sitePageMetadata("/contact");

export default function Layout({ children }: LayoutProps<"/contact">) {
  return children;
}
