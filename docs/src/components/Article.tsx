import Image from "next/image";

// I could use FrontMatter, but I just prefer to use a component in mdx. Seems simpler to me.
// See: https://www.josephrex.me/frontmatter-with-nextjs-and-mdx/

export default function Article({
  children,
  title,
  author,
  authorLink,
  date,
  image,
  imageAlt,
}: {
  children: React.ReactNode;
  title: string;
  author: string;
  authorLink: string;
  date: Date;
  image: string;
  imageAlt: string;
}) {
  return (
    <article
      className={[
        "mx-auto my-24 w-full max-w-[65ch] px-4 pb-40",
        "prose lg:text-xl",
        // dark:prose-invert sm:prose-lg md:prose-xl",
        "prose-blockquote:font-normal prose-blockquote:not-italic prose-blockquote:text-default-muted",
      ].join(" ")}
    >
      {/* https://stackoverflow.com/a/7295013/10476393 */}
      <header>
        <h1>{title}</h1>
        <div className="byline vcard">
          <address className="author">
            By{" "}
            <a rel="author" className="url fn n" href={authorLink}>
              {author}
            </a>
          </address>
          <time dateTime={date.toISOString().slice(0, 10)}>
            {date.toLocaleDateString("en-US", {
              timeZone: "UTC",
              day: "numeric",
              month: "long",
              year: "numeric",
            })}
          </time>
        </div>
        <Image
          src={image}
          alt={imageAlt}
          width={1200}
          height={630}
          sizes="(min-width: 800px) 780px, 100vw"
          priority
          className="rounded-lg"
        />
      </header>
      {children}
    </article>
  );
}
