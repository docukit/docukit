import { codeToTokens } from "shiki";
import { ModesDemo } from "./ModesDemo";

const SNIPPET = `const doc = new Doc({
  type: "notes",
  mode: ordered(),
  extensions: [{ nodes: [NoteNode] }],
});`;

export async function ModesSection() {
  // The dark theme of the code blocks of the docs, see `source.config.ts`
  const { tokens } = await codeToTokens(SNIPPET, {
    lang: "ts",
    theme: "dark-plus",
  });
  const lines = tokens.map((line) =>
    line.map(({ content, color }) => ({ content, color })),
  );
  return <ModesDemo lines={lines} />;
}
