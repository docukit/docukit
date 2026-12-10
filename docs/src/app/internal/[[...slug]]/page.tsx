import { internalSource } from "@/lib/source";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/page";
import { notFound } from "next/navigation";
import { getMDXComponents } from "@/mdx-components";
import type { Metadata } from "next";
import { createRelativeLink } from "fumadocs-ui/mdx";
import { Report } from "@/components/internal/Report";

export default async function Page(props: PageProps<"/internal/[[...slug]]">) {
  const params = await props.params;
  const page = internalSource.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;

  return (
    <DocsPage toc={page.data.toc} full={page.data.full}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MDX
          components={getMDXComponents({
            a: createRelativeLink(internalSource, page),
            Report,
          })}
        />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return internalSource.generateParams();
}

export async function generateMetadata(
  props: PageProps<"/internal/[[...slug]]">,
): Promise<Metadata> {
  const params = await props.params;
  const page = internalSource.getPage(params.slug);
  if (!page) notFound();

  return {
    title: `${page.data.title} · Internal`,
    description: page.data.description,
    robots: { index: false, follow: false },
  };
}
