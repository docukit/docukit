// The race page's scoring rule, ported from race-scoreboard/score.ts:
// - a race counts only if it matches the expected result in both server orders;
// - "delete paragraph ‖ type in it" counts for nobody (a policy case on the page);
// - "duplicated" is the rule deduced in the research: a word of the expected result appears more times in the result.

export const POLICY_CASE = "races/delete-paragraph-type-in-it";

const textsOf = (notation: string): string[] =>
  [...notation.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, text]) => text ?? "");

const wordCounts = (notation: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const text of textsOf(notation)) {
    for (const word of text.split(/\s+/).filter(Boolean)) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return counts;
};

export function hasDuplicatedText(expected: string, actual: string): boolean {
  if (expected === "each paragraph exactly once") {
    const parts = actual.split(" / ");
    return new Set(parts).size !== parts.length;
  }
  const expectedCounts = wordCounts(expected);
  const actualCounts = wordCounts(actual);
  return [...expectedCounts].some(
    ([word, count]) => (actualCounts.get(word) ?? 0) > count,
  );
}

export function matchesPublished(expected: string, actual: string): boolean {
  if (expected === "each paragraph exactly once") {
    return (
      [...actual.split(" / ")].sort().join("|") ===
      ['paragraph("one")', 'paragraph("three")', 'paragraph("two")'].join("|")
    );
  }
  const alternative = expected.match(/"([^"]*)" or "([^"]*)"/);
  if (alternative === null) return expected === actual;
  const [full, left, right] = alternative;
  return (
    expected.replace(full, `"${left}"`) === actual ||
    expected.replace(full, `"${right}"`) === actual
  );
}
