#!/usr/bin/env node
// Publishes every public package as `<version>-canary.<stamp>` under the npm
// `canary` tag. `<version>` is the next patch or the next minor. The canary
// versions only exist while this script runs: every package.json goes back to
// its original content at the end.
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdtempSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  canaryStamp,
  canaryVersion,
  isCanaryBump,
  verifyPublishedSpecs,
} from "./publish-utils.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const [arg = "patch", ...rest] = process.argv.slice(2);
const verifyCurrent = arg === "--verify-current";
const bump = verifyCurrent ? "patch" : arg;
if (rest.length || !isCanaryBump(bump)) {
  console.error(
    "Usage: node scripts/publish-canary.ts [patch|minor|--verify-current]",
  );
  process.exit(1);
}

type WorkspacePackage = {
  name: string;
  version?: string;
  private?: boolean;
  path: string;
};

const run = (cmd: string) => {
  console.log(`$ ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: "inherit" });
};
const captureRequired = (cmd: string, cwd = ROOT): string => {
  console.log(`$ ${cmd}`);
  return execSync(cmd, { cwd, encoding: "utf8" }).trim();
};
const capture = (cmd: string): string | undefined => {
  try {
    return execSync(cmd, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
};

const workspace = JSON.parse(
  captureRequired("pnpm -r ls --json --depth -1"),
) as WorkspacePackage[];

const stamp = canaryStamp(new Date());
const packages = workspace.flatMap(({ name, version, path, ...pkg }) =>
  !pkg.private && version
    ? [{ name, path, canary: canaryVersion(version, stamp, bump) }]
    : [],
);

if (packages.length === 0) {
  console.error("✖ no publishable packages found");
  process.exit(1);
}

const setOutput = (published: boolean) => {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `published=${published}\n`);
  }
};

// Each canary records its commit in `gitHead`. Check all packages so a partial
// publication or a newer canary cannot move the docs to the wrong commit.
const head = captureRequired("git rev-parse HEAD");
const mismatch = packages.find(
  ({ name }) => capture(`npm view ${name}@canary gitHead`) !== head,
);
if (verifyCurrent) {
  if (mismatch) {
    console.error(`✖ Cannot verify ${mismatch.name}@canary points to ${head}`);
    process.exit(1);
  }
  console.log(`✓ every canary points to ${head}`);
  process.exit(0);
}

if (!mismatch) {
  console.log(`✓ every canary is already at ${head}, nothing to publish`);
  setOutput(false);
  process.exit(0);
}

const originals = new Map<string, string>();
const published: string[] = [];
const packDir = mkdtempSync(join(tmpdir(), "docukit-canary-"));

try {
  // Write every canary version before packing anything: `pnpm pack` turns
  // `workspace:*` into the sibling's exact version, so siblings must already
  // be canaries.
  for (const { path, canary } of packages) {
    const pkgPath = join(path, "package.json");
    const raw = readFileSync(pkgPath, "utf8");
    originals.set(pkgPath, raw);
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    writeFileSync(
      pkgPath,
      `${JSON.stringify({ ...pkg, version: canary, gitHead: head }, null, 2)}\n`,
    );
  }

  for (const { name, path, canary } of packages) {
    const packedPath = captureRequired(
      `pnpm pack --pack-destination ${JSON.stringify(packDir)}`,
      path,
    );
    const tarball = resolve(path, packedPath);
    run(
      `npm publish ${JSON.stringify(tarball)} --access public --provenance --tag canary`,
    );
    published.push(`${name}@${canary}`);
  }
} finally {
  for (const [pkgPath, raw] of originals) writeFileSync(pkgPath, raw);
}

const verifyFailed = await verifyPublishedSpecs(published, {
  readVersion: (spec) => capture(`npm view ${spec} version 2>/dev/null`),
  onRetry: (spec, attempt, attempts) => {
    console.log(
      `Waiting for ${spec} to appear on npm (${attempt}/${attempts})...`,
    );
  },
});

console.log("\n=== Canary summary ===");
for (const spec of published) console.log(`  + ${spec}`);
if (verifyFailed.length) {
  console.warn("\n⚠ npm registry propagation is still pending:");
  for (const spec of verifyFailed) console.warn(`  - ${spec}`);
}

setOutput(true);
console.log(`\n✓ install with: npm i ${packages[0]?.name}@canary`);
