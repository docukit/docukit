import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { blog } from "@/lib/source";

const posts = blog
  .getPages()
  .sort((a, b) => b.data.date.getTime() - a.data.date.getTime());

const title = "DocuKit Blog";
const description = "News and ideas about collaborative documents.";

export function generateMetadata(): Metadata {
  const latest = posts[0];
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: "/blog" },
    openGraph: {
      type: "website",
      siteName: "DocuKit",
      locale: "en_US",
      title,
      description,
      url: "/blog",
      ...(latest && {
        images: [
          {
            url: latest.data.image,
            width: 1200,
            height: 630,
            alt: latest.data.imageAlt,
          },
        ],
      }),
    },
    twitter: { card: "summary_large_image", site: "@docnode" },
  };
}

export default function BlogIndexPage() {
  return (
    <main className="container mx-auto grow px-4 py-8">
      <h1 className="mb-8 text-4xl font-bold">Latest Blog Posts</h1>
      <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
        {posts.map((post, index) => (
          <Link
            key={post.url}
            href={post.url}
            className="bg-fd-secondary block overflow-hidden rounded-lg shadow-md transition-transform hover:scale-105"
          >
            <Image
              src={post.data.image}
              alt={post.data.imageAlt}
              width={1200}
              height={630}
              sizes="(min-width: 1024px) 33vw, (min-width: 768px) 50vw, 100vw"
              // It is the biggest thing on the screen: load it first.
              priority={index === 0}
            />
            <div className="p-6">
              <h2 className="mb-2 text-xl font-semibold">{post.data.title}</h2>
              <p className="text-fd-muted-foreground">
                {post.data.description}
              </p>
            </div>
          </Link>
        ))}
      </div>
    </main>
  );
}
