// What a table or a summary may publish, and how it says it (README rules 7, 13 and 16): the relevance of every row and
// column, the margin a verdict needs in each tier, the bimodality alert and the short warning of a cell. Shared by
// compare.ts, ic-compare.ts, quick-compare.ts, quick-table.ts and summary-table.ts, so they all follow the same rules.

export type Rel = "hi" | "mid" | "lo";
/** Row -> short Spanish description for the artifact's tables, and its relevance. */
export const ROW_TEXT: Record<string, [string, Rel]> = {
  "[B4]": ["editar un paper real (260.000 ediciones)", "hi"],
  "[B1.1]": ["tipear al final", "mid"],
  "[B1.2]": ["pegar un texto", "mid"],
  "[B1.3]": ["tipear al revés", "lo"],
  "[B1.4]": ["letras al azar", "mid"],
  "[B1.5]": ["palabras al azar", "mid"],
  "[B1.6]": ["pegar y borrar todo", "mid"],
  "[B1.7]": ["insertar y borrar al azar", "mid"],
  "[B2.1]": ["dos escriben a la vez al principio", "lo"],
  "[B2.2]": ["dos escriben letras al azar", "mid"],
  "[B2.3]": ["dos escriben palabras al azar", "mid"],
  "[B2.4]": ["dos insertan y borran", "mid"],
  "[B3.5]": ["465 escriben texto a la vez", "mid"],
  "[B1.8]": ["agregar números al final", "lo"],
  "[B1.9]": ["pegar una lista", "lo"],
  "[B1.10]": ["agregar números al principio", "lo"],
  "[B1.11]": ["números al azar", "lo"],
  "[B3.1]": ["465 escriben un número", "lo"],
  "[B3.2]": ["465 escriben un objeto", "lo"],
  "[B3.3]": ["465 escriben un string", "lo"],
  "[B3.4]": ["465 insertan en lista", "lo"],
  "[G1.8]": ["agregar números al final, justo", "lo"],
  "[G1.9]": ["pegar una lista, justo", "lo"],
};
/** Column key (any of the names the scripts use) -> relevance. */
const COL_REL: Record<string, Rel> = {
  bytes: "hi",
  doc: "hi",
  docGzip: "hi",
  docRaw: "hi",
  load: "hi",
  loadNoGc: "hi",
  mem: "mid",
  memFair: "mid",
  time: "mid",
  save: "lo",
  saveOnce: "lo",
  loadKevin: "lo",
};
const RANK: Record<Rel, number> = { hi: 2, mid: 1, lo: 0 };
/** "[B1.8] Append N numbers" or "[B1.8]" -> "[B1.8]". */
const shortRow = (row: string) => row.slice(0, row.indexOf("]") + 1);
/** A cell's relevance: the lower of its row's and its column's. */
export function relevance(row: string, col: string): Rel {
  const r = ROW_TEXT[shortRow(row)]?.[1] ?? "lo";
  const c = COL_REL[col] ?? "lo";
  return RANK[r] <= RANK[c] ? r : c;
}

/** Half the width of an interval, in points: the "±N" of a cell. */
export const marginOf = (ci: [number, number]) => (ci[1] - ci[0]) / 2;
/** Per change: a verdict needs a margin of at most ±5 points (±3 is the goal). */
export const CHANGE_MARGIN = 5;
/** Full method: ±2 points for high-relevance timing cells, ±5 for the rest. */
export const fullMargin = (row: string, col: string) =>
  relevance(row, col) === "hi" ? 2 : 5;
export const flagMargin = (limit: number) => `margin above ±${limit} points`;

/**
 * Bimodality alert (README rule 13): sorted samples with a jump larger than 30 % of the median between two neighbours,
 * and at least 10 % of the samples on each side. An alert to look at, never a veto and never a cause.
 */
export function bimodal(values: number[]) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const n = s.length;
  if (n < 4) return undefined;
  const median = n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
  const side = Math.ceil(0.1 * n);
  let best: { low: number; high: number; jumpPct: number } | undefined;
  for (let i = side; i <= n - side; i++) {
    const jumpPct = ((s[i]! - s[i - 1]!) / Math.abs(median)) * 100;
    if (jumpPct > 30 && (!best || jumpPct > best.jumpPct))
      best = { low: i, high: n - i, jumpPct };
  }
  return best;
}
export const FLAG_BIMODAL = "bimodal samples (alert)";

export const NO_VERDICT_UNPAIRED = "no verdict: unpaired reference";
export const CLEAN = { es: "Medición limpia", en: "Clean measurement" };

/**
 * The short warning of a cell, or undefined when noise does not change its reading. It names a cause only when the
 * benchmark has evidence for it (the GC pass, the replacement cap, the pairing check).
 */
export function warningOf(
  c: {
    outcome: string;
    ci?: [number, number] | undefined;
    flags?: string[] | undefined;
    qualifier?: string | undefined;
  },
  lang: "es" | "en" = "es",
) {
  const es = lang === "es";
  const parts: string[] = [];
  const m = c.ci ? Math.ceil(marginOf(c.ci)) : undefined;
  if (c.outcome === "inconclusive")
    parts.push(
      es
        ? `⚠ Sin veredicto · margen ±${m} puntos`
        : `⚠ No verdict · margin ±${m} points`,
    );
  else if (c.outcome === "no verdict: A/B drift")
    parts.push(
      es
        ? "⚠ Sin veredicto · las tandas A y B no coinciden"
        : "⚠ No verdict · runs A and B disagree",
    );
  else if (c.outcome === "no verdict: busy machine")
    parts.push(
      es
        ? "⚠ Sin veredicto · máquina ocupada (tope de reemplazos)"
        : "⚠ No verdict · busy machine (replacement cap reached)",
    );
  else if (c.outcome === NO_VERDICT_UNPAIRED)
    parts.push(
      es
        ? "⚠ Sin veredicto · la referencia no se midió en la misma corrida"
        : "⚠ No verdict · the reference was not measured in the same run",
    );
  else if (c.qualifier && (c.outcome === "better" || c.outcome === "worse"))
    parts.push(
      c.outcome === "better"
        ? es
          ? "⚠ Gana en esta secuencia · la ventaja depende de dónde cae el GC"
          : "⚠ Better in this sequence · the gap depends on where the GC lands"
        : es
          ? "⚠ Pierde en esta secuencia · la diferencia depende de dónde cae el GC"
          : "⚠ Worse in this sequence · the gap depends on where the GC lands",
    );
  if (c.flags?.includes(FLAG_BIMODAL))
    parts.push(
      es
        ? "⚠ Muestras en dos grupos (alerta, sin causa confirmada)"
        : "⚠ Samples in two groups (alert, no confirmed cause)",
    );
  return parts.length ? parts.join(" · ") : undefined;
}
