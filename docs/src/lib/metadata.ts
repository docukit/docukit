import type { Metadata } from "next";

export const SITE_URL = "https://docukit.dev";

/** The image of any page that does not have its own. */
const DEFAULT_IMAGE = "/og/image.png";

/** The pages that do not come from `content`. The home page is `/`. */
export const sitePages = {
  "/": {
    title: "Build local-first apps, faster",
    description:
      "Type-safe documents, conflict-free sync, and real-time collaboration for modern local-first applications.",
  },
  "/about": {
    title: "About",
    description:
      "The story behind DocNode and DocSync, credits, and acknowledgements.",
  },
  "/branding": {
    title: "Branding",
    description: "The logos and colors of DocuKit.",
  },
  "/contact": {
    title: "Contact Us",
    description: "Have a question or feedback? We'd love to hear from you.",
  },
  "/examples": {
    title: "Examples",
    description:
      "Interactive examples showing DocNode and DocSync in multi-client workflows.",
  },
  "/examples/editor": {
    title: "Lexical Editor Example",
    description:
      "A collaborative rich text editor with formatting, presence, undo, and multi-client sync.",
  },
  "/examples/subdocs": {
    title: "Subdocs Example",
    description:
      "A nested document UI that syncs primary and secondary DocNode documents.",
  },
  "/license": {
    title: "License",
    description: "Usage permissions for DocNode and DocSync.",
  },
} as const;

type SitePath = keyof typeof sitePages;

export function isSitePath(path: string): path is SitePath {
  return path in sitePages;
}

/**
 * Next.js replaces `openGraph` and `twitter` whole, it does not merge them with
 * the ones of the layout. So every page has to set all of their fields.
 */
export function createMetadata({
  title,
  description,
  path,
  image = DEFAULT_IMAGE,
}: {
  title: NonNullable<Metadata["title"]>;
  description?: string | undefined;
  /** Leave it out for metadata that several pages share. */
  path?: string;
  image?: string;
}): Metadata {
  return {
    title,
    description,
    ...(path && { alternates: { canonical: path } }),
    openGraph: {
      type: "website",
      siteName: "DocuKit",
      locale: "en_US",
      ...(path && { url: path }),
      images: [{ url: image, width: 1200, height: 630 }],
    },
    twitter: { card: "summary_large_image", site: "@docnode" },
  };
}

export function sitePageMetadata(path: SitePath) {
  const { title, description } = sitePages[path];
  return createMetadata({
    title: path === "/" ? { absolute: `DocuKit: ${title}` } : title,
    description,
    path,
    image: path === "/" ? DEFAULT_IMAGE : `/og${path}/image.png`,
  });
}
