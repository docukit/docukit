import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { createMDX } from "fumadocs-mdx/next";

// Import env here to validate during build
const jiti = createJiti(fileURLToPath(import.meta.url));
await jiti.import("./src/env");

const withMDX = createMDX({
  mdxOptions: {
    rehypeCodeOptions: {
      // Used in other places!
      themes: { light: "light-plus", dark: "dark-plus" },
    },
  },
});

const NOINDEX = { key: "X-Robots-Tag", value: "noindex, nofollow" };

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  redirects() {
    return [
      {
        source: "/local-first",
        destination: "/blog/local-first",
        permanent: true, // 301 redirect
      },
      // Providers covers what this page had.
      {
        source: "/docsync/persistence",
        destination: "/docsync/providers",
        permanent: true,
      },
      // Redirect old /docs/ URLs to /docnode
      {
        source: "/docs/:path*",
        destination: "/docnode/:path*",
        permanent: true,
      },
      { source: "/docs", destination: "/docnode", permanent: true },
    ];
  },
  // The internal reports are for the maintainers, not for search engines.
  headers() {
    return [
      { source: "/internal", headers: [NOINDEX] },
      { source: "/internal/:path*", headers: [NOINDEX] },
      { source: "/internal-reports/:path*", headers: [NOINDEX] },
    ];
  },
  rewrites() {
    return [
      // The Markdown of a page, for LLMs. Before the others, which match it too.
      {
        source: "/:product(docnode|docsync)/:path*.mdx",
        destination: "/llms.mdx/:product/:path*",
      },
      // Map clean URLs to internal /docs/ structure
      { source: "/docnode/:path*", destination: "/docs/docnode/:path*" },
      { source: "/docnode", destination: "/docs/docnode" },
      { source: "/docsync/:path*", destination: "/docs/docsync/:path*" },
      { source: "/docsync", destination: "/docs/docsync" },
      { source: "/doceditor/:path*", destination: "/docs/doceditor/:path*" },
      { source: "/doceditor", destination: "/docs/doceditor" },
      { source: "/docgrid/:path*", destination: "/docs/docgrid/:path*" },
      { source: "/docgrid", destination: "/docs/docgrid" },
    ];
  },
};

export default withMDX(config);
