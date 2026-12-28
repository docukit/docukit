import type { MetadataRoute } from "next";
import { SITE_URL, sitePages } from "@/lib/metadata";
import { blog, source } from "@/lib/source";

export default function sitemap(): MetadataRoute.Sitemap {
  const paths = [
    ...Object.keys(sitePages),
    "/blog",
    ...source
      .getPages()
      .filter((page) => !page.data.comingSoon)
      .map((page) => page.url),
  ];
  return [
    ...paths.map((path) => ({ url: new URL(path, SITE_URL).href })),
    ...blog
      .getPages()
      .map((page) => ({
        url: new URL(page.url, SITE_URL).href,
        lastModified: page.data.date,
      })),
  ];
}
