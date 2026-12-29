import { describe, expect, test } from "vitest";
import {
  canaryStamp,
  canaryVersion,
  resolveReleaseTag,
  verifyPublishedSpecs,
} from "./publish-utils.ts";

describe("canary versions", () => {
  const stamp = canaryStamp(new Date("2026-12-08T15:30:45.123Z"));

  test("the stamp is the UTC date and time", () => {
    expect(stamp).toBe("20261208153045");
  });

  test("a stable version moves to the next patch", () => {
    expect(canaryVersion("0.4.1", stamp, "patch")).toBe(
      "0.4.2-canary.20261208153045",
    );
  });

  test("a prerelease keeps its release", () => {
    expect(canaryVersion("0.4.1-alpha.4", stamp, "patch")).toBe(
      "0.4.1-canary.20261208153045",
    );
  });

  test.each(["0.4.1", "0.4.1-alpha.4"])(
    "with minor, %s moves to the next minor",
    (version) => {
      expect(canaryVersion(version, stamp, "minor")).toBe(
        "0.5.0-canary.20261208153045",
      );
    },
  );

  test("rejects a version that is not semver", () => {
    expect(() => canaryVersion("next", stamp, "patch")).toThrow(
      "cannot make a canary from version next",
    );
  });
});

describe("resolveReleaseTag", () => {
  test("reads the tag from a squash-merged release commit", () => {
    expect(
      resolveReleaseTag("chore: release v0.4.1-alpha.2 (#62)", [
        "0.4.1",
        "0.4.1-alpha.2",
      ]),
    ).toBe("v0.4.1-alpha.2");
  });

  test("rejects a tag that does not match a publishable package", () => {
    expect(() =>
      resolveReleaseTag("chore: release v0.4.2 (#63)", [
        "0.4.1",
        "0.4.1-alpha.2",
      ]),
    ).toThrow(
      "release tag v0.4.2 does not match a publishable package version",
    );
  });

  test("rejects a commit that is not a release", () => {
    expect(() =>
      resolveReleaseTag("fix: make publishing resilient", [
        "0.4.1",
        "0.4.1-alpha.2",
      ]),
    ).toThrow("cannot derive release tag from a 'chore: release v...' commit");
  });
});

describe("verifyPublishedSpecs", () => {
  test("checks packages in parallel while npm metadata becomes visible", async () => {
    const first = "@docukit/docsync@0.4.1-alpha.2";
    const second = "@docukit/docsync-react@0.4.1-alpha.2";
    const reads = new Map<string, number>();
    const trace: string[] = [];

    const failures = await verifyPublishedSpecs([first, second], {
      attempts: 3,
      delayMs: 0,
      readVersion: (spec) => {
        trace.push(spec);
        const count = (reads.get(spec) ?? 0) + 1;
        reads.set(spec, count);
        return count === 2 ? "0.4.1-alpha.2" : undefined;
      },
      wait: async () => Promise.resolve(),
    });

    expect(failures).toStrictEqual([]);
    expect(trace.slice(0, 2)).toStrictEqual([first, second]);
  });

  test("reports packages still missing after the retry window", async () => {
    const spec = "@docukit/docsync@0.4.1-alpha.2";

    const failures = await verifyPublishedSpecs([spec], {
      attempts: 2,
      delayMs: 0,
      readVersion: () => undefined,
      wait: async () => Promise.resolve(),
    });

    expect(failures).toStrictEqual([`${spec} (registry: not found)`]);
  });
});
