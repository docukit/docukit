import { existsSync } from "node:fs";
import {
  defineConfig,
  defineDocs,
  defineCollections,
  frontmatterSchema,
  metaSchema,
} from "fumadocs-mdx/config";
import { z } from "zod";

// You can customise Zod schemas for frontmatter and `meta.json` here
// see https://fumadocs.vercel.app/docs/mdx/collections#define-docs
export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: frontmatterSchema,
    postprocess: { includeProcessedMarkdown: true },
  },
  meta: { schema: metaSchema },
});

// Internal reports, for the maintainers: never in search or llms.txt.
export const internal = defineDocs({
  dir: "content/internal",
  docs: { schema: frontmatterSchema },
  meta: { schema: metaSchema },
});

// Blog posts collection
export const blogPosts = defineCollections({
  type: "doc",
  dir: "content/blog",
  schema: frontmatterSchema.extend({
    author: z.string(),
    date: z.coerce.date(),
    /** 1200x630, in `public`. For the blog list, the post and social networks. */
    image: z
      .string()
      .startsWith("/")
      .refine((path) => existsSync(`public${path}`), "No such file in public"),
    imageAlt: z.string(),
  }),
});

export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      themes: {
        light: "light-plus", // VS Code Light theme
        dark: "dark-plus", // VS Code Dark theme
      },
    },
  },
});
