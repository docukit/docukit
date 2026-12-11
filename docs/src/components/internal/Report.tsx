/**
 * An internal report: a self-contained HTML page (with its own tabs, tooltips
 * and before/after toggles), shown as it is.
 */
export function Report({ src, title }: { src: string; title: string }) {
  return (
    <div className="not-prose flex flex-col gap-2">
      <a
        href={src}
        target="_blank"
        rel="noreferrer"
        className="text-fd-muted-foreground text-sm underline"
      >
        Open the report in its own tab
      </a>
      <iframe
        src={src}
        title={`${title} report`}
        className="border-fd-border h-[calc(100vh-12rem)] min-h-[32rem] w-full rounded-lg border"
      />
    </div>
  );
}
