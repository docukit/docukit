import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { notFound } from "next/navigation";
import { ImageResponse } from "next/og";
import {
  DefaultImage,
  isProduct,
  ProductImage,
  SiteImage,
} from "@/components/og/OgImage";
import { isSitePath, sitePages } from "@/lib/metadata";
import { getPageImage, source } from "@/lib/source";

// Every image is made in the build.
export const revalidate = false;
export const dynamicParams = false;

function getImage(slugs: string[]) {
  if (slugs.length === 0) return <DefaultImage />;

  const path = `/${slugs.join("/")}`;
  if (isSitePath(path)) return <SiteImage {...sitePages[path]} />;

  const page = source.getPage(slugs);
  const product = slugs[0];
  if (!page || !isProduct(product)) notFound();

  const { title, description } = page.data;
  // "Introduction" says nothing outside of the docs.
  return slugs.length === 1 ? (
    <ProductImage product={product} title={description ?? title} />
  ) : (
    <ProductImage product={product} title={title} description={description} />
  );
}

const readFont = (file: string) =>
  readFile(join(process.cwd(), "src/assets/fonts", file));

export async function GET(
  _req: Request,
  { params }: RouteContext<"/og/[...slug]">,
) {
  const { slug } = await params;
  const [medium, black] = await Promise.all([
    readFont("Geist-Medium.ttf"),
    readFont("Geist-Black.ttf"),
  ]);

  return new ImageResponse(getImage(slug.slice(0, -1)), {
    width: 1200,
    height: 630,
    fonts: [
      { name: "Geist", data: medium, weight: 500 },
      { name: "Geist", data: black, weight: 900 },
    ],
  });
}

export function generateStaticParams() {
  return [
    ...Object.keys(sitePages).map((path) => ({
      slug: [...path.split("/").filter(Boolean), "image.png"],
    })),
    ...source.getPages().map((page) => ({ slug: getPageImage(page).segments })),
  ];
}
