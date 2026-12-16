import type { Metadata } from "next";
import { notFound } from "next/navigation";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { blog } from "@/lib/source";
import Article from "@/components/Article";

export default async function BlogPostPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const page = blog.getPage([params.slug]);

  if (!page) notFound();
  const Mdx = page.data.body;

  return (
    <Article
      title={page.data.title}
      author={page.data.author}
      authorLink={"https://x.com/GermanJablo"}
      date={page.data.date}
      image={page.data.image}
      imageAlt={page.data.imageAlt}
    >
      <Mdx components={defaultMdxComponents} />
    </Article>
  );
}

export function generateStaticParams(): { slug: string }[] {
  return blog.getPages().map((page) => ({ slug: page.slugs[0] }));
}

export async function generateMetadata(props: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const params = await props.params;
  const page = blog.getPage([params.slug]);

  if (!page) notFound();

  const { title, description, author, date, image, imageAlt } = page.data;
  return {
    title,
    description,
    alternates: { canonical: page.url },
    openGraph: {
      type: "article",
      siteName: "DocuKit",
      locale: "en_US",
      title,
      description,
      url: page.url,
      publishedTime: date.toISOString(),
      authors: [author],
      images: [{ url: image, width: 1200, height: 630, alt: imageAlt }],
    },
    twitter: {
      card: "summary_large_image",
      site: "@docnode",
      creator: "@GermanJablo",
    },
  };
}
