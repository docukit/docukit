const releaseCommitPattern =
  /^chore: release (v\d+\.\d+\.\d+(?:-alpha\.\d+)?)(?: \(#\d+\))?$/;

export const resolveReleaseTag = (
  commitSubject: string,
  packageVersions: string[],
) => {
  const commitMatch = releaseCommitPattern.exec(commitSubject.trim());
  const releaseTag = commitMatch?.[1];

  if (!releaseTag) {
    throw new Error(
      "cannot derive release tag from a 'chore: release v...' commit",
    );
  }

  const releaseVersion = releaseTag.slice(1);
  if (!packageVersions.includes(releaseVersion)) {
    throw new Error(
      `release tag ${releaseTag} does not match a publishable package version`,
    );
  }

  return releaseTag;
};

/** UTC date and time as `YYYYMMDDHHmmss`, so later canaries sort higher. */
export const canaryStamp = (date: Date) =>
  date.toISOString().replace(/\D/g, "").slice(0, 14);

type CanaryBump = "patch" | "minor";

export const isCanaryBump = (value: string): value is CanaryBump =>
  value === "patch" || value === "minor";

/**
 * With `patch`, a stable version gets the next patch (`0.4.1` ->
 * `0.4.2-canary.<stamp>`) and a prerelease keeps its release (`0.4.1-alpha.4`
 * -> `0.4.1-canary.<stamp>`). With `minor`, both get the next minor
 * (`0.5.0-canary.<stamp>`). Either way the canary sorts above the current
 * version and below the next stable one.
 */
export const canaryVersion = (
  version: string,
  stamp: string,
  bump: CanaryBump,
) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version);
  if (!match) throw new Error(`cannot make a canary from version ${version}`);
  const [, major, minor, patch, prerelease] = match;
  if (bump === "minor") {
    return `${major}.${Number(minor) + 1}.0-canary.${stamp}`;
  }
  const canaryPatch = prerelease ? Number(patch) : Number(patch) + 1;
  return `${major}.${minor}.${canaryPatch}-canary.${stamp}`;
};

const expectedVersion = (spec: string) => spec.slice(spec.lastIndexOf("@") + 1);

const defaultWait = (delayMs: number): Promise<void> =>
  new Promise((resolveWait) => {
    setTimeout(resolveWait, delayMs);
  });

export const verifyPublishedSpecs = async (
  specs: string[],
  options: {
    readVersion: (spec: string) => string | undefined;
    attempts?: number;
    delayMs?: number;
    wait?: (delayMs: number) => Promise<void>;
    onRetry?: (spec: string, attempt: number, attempts: number) => void;
  },
) => {
  const attempts = options.attempts ?? 61;
  const delayMs = options.delayMs ?? 5_000;
  const wait = options.wait ?? defaultWait;

  const failures = await Promise.all(
    specs.map(async (spec) => {
      const expected = expectedVersion(spec);

      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const actual = options.readVersion(spec);
        if (actual === expected) return undefined;

        if (attempt < attempts) {
          options.onRetry?.(spec, attempt, attempts);
          await wait(delayMs);
        } else {
          return `${spec} (registry: ${actual ?? "not found"})`;
        }
      }

      return `${spec} (registry: not found)`;
    }),
  );

  return failures.filter((failure) => failure !== undefined);
};
