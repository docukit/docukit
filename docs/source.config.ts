import { statSync } from "node:fs";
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
    schema: frontmatterSchema.extend({
      /** Shows a "Coming soon" note, and hides the page from search engines. */
      comingSoon: z.boolean().default(false),
    }),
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
    /**
     * 1200x630, in `public`. For the blog list, the post and social networks.
     * WhatsApp documents a limit of 600 KB, but many people see it fail from
     * 300 KB.
     */
    image: z
      .string()
      .startsWith("/")
      .refine((path) => {
        const file = statSync(`public${path}`, { throwIfNoEntry: false });
        return file !== undefined && file.size <= 300_000;
      }, "It must be a file of `public`, of 300 KB or less"),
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
