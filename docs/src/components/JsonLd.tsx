/** Structured data for search engines: https://schema.org */
export function JsonLd({ data }: { data: Record<string, unknown> }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        // A "<" in a title must not close the script.
        __html: JSON.stringify(data).replace(/</g, "\\u003c"),
      }}
    />
  );
}
