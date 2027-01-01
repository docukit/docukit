import type { PresenceUser } from "../types.js";

const COLORS = [
  "#2563eb",
  "#16a34a",
  "#db2777",
  "#9333ea",
  "#ea580c",
  "#0891b2",
  "#4f46e5",
  "#dc2626",
  "#0d9488",
  "#7c3aed",
  "#ca8a04",
  "#0284c7",
];

/** Who a user is for the others: the color goes with the name, or it is any. */
export function resolvePresenceUser({ name, color }: PresenceUser = {}) {
  let hash = name === undefined ? Math.floor(Math.random() * COLORS.length) : 0;
  for (const letter of name ?? "")
    hash = (hash * 31 + letter.charCodeAt(0)) | 0;
  return {
    name: name ?? "Anonymous",
    color: color ?? COLORS[Math.abs(hash) % COLORS.length]!,
  };
}
