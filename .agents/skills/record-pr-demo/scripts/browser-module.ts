import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

/**
 * Browsers cannot run TypeScript. The recording chrome, sidebar and
 * accessibility observer are injected into the recording page as source, so
 * their types are removed first.
 */
export async function readBrowserModule(url: URL): Promise<string> {
  return stripTypeScriptTypes(await readFile(url, "utf8"));
}
