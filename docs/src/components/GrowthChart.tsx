"use client";

import { useState } from "react";

/**
 * Saved size of a 10,000-letter text while its words are replaced, letter by
 * letter: each session opens the saved document and replaces 200 words in one
 * area of 500 letters. Bytes of `JSON.stringify(doc.toJSON())` (DocNode 0.6.0)
 * in each mode, and of `Y.encodeStateAsUpdateV2` (Yjs 13.6.29, its smallest
 * format, with `gc` on and no undo manager). Measured by
 * `tests/docnode/benchmarks/kevin/growth.test.ts`.
 */
const POINTS = [
  { words: 0, docnode: 10_066, crdt: 10_079, yjs: 10_032 },
  { words: 10_000, docnode: 21_778, crdt: 85_930, yjs: 164_959 },
  { words: 20_000, docnode: 22_841, crdt: 156_653, yjs: 304_558 },
  { words: 30_000, docnode: 23_038, crdt: 227_467, yjs: 441_152 },
];
const LAST = POINTS[POINTS.length - 1];

const WIDTH = 448;
const HEIGHT = 206;
const LEFT = 62;
const RIGHT = 424;
const TOP = 20;
const BOTTOM = 166;
const x = (words: number) => LEFT + (words / 30_000) * (RIGHT - LEFT);
const y = (bytes: number) => BOTTOM - (bytes / 480_000) * (BOTTOM - TOP);

const kb = (bytes: number) =>
  `${Math.round(bytes / 1000).toLocaleString("en")} KB`;
const count = (words: number) => words.toLocaleString("en");

const SERIES = [
  {
    key: "yjs",
    name: "Yjs",
    color: "stroke-[#f47230] dark:stroke-[#e76624]",
    fill: "fill-[#f47230] dark:fill-[#e76624]",
    dot: "bg-[#f47230] dark:bg-[#e76624]",
  },
  {
    key: "crdt",
    name: "DocNode crdt()",
    color: "stroke-[#8b5cf6] dark:stroke-[#a78bfa]",
    fill: "fill-[#8b5cf6] dark:fill-[#a78bfa]",
    dot: "bg-[#8b5cf6] dark:bg-[#a78bfa]",
  },
  {
    key: "docnode",
    name: "DocNode ordered()",
    color: "stroke-[#257de0] dark:stroke-[#338ced]",
    fill: "fill-[#257de0] dark:fill-[#338ced]",
    dot: "bg-[#257de0] dark:bg-[#338ced]",
  },
] as const;

export function GrowthChart() {
  const [active, setActive] = useState<number>();
  const point = active === undefined ? undefined : POINTS[active];

  return (
    <div className="not-prose my-6">
      <figure className="mx-auto max-w-md">
        <figcaption className="mb-3">
          <div className="text-base font-semibold">
            The text never gets longer
          </div>
          <div className="text-fd-muted-foreground text-sm">
            Saved size of a 10,000-letter text as its words are replaced
          </div>
        </figcaption>
        <div className="mb-1 flex gap-5 text-sm">
          {SERIES.map(({ key, name, dot }) => (
            <span key={key} className="flex items-center gap-2">
              <span className={`h-0.5 w-4 ${dot}`} />
              {name}
            </span>
          ))}
        </div>
        <div className="relative">
          <svg
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            className="h-auto w-full"
            role="img"
            aria-label="Yjs grows from 10 KB to 441 KB after 30,000 replaced words, and DocNode crdt() to 227 KB. DocNode ordered() goes from 10 KB to 23 KB and stays there."
            onPointerLeave={() => setActive(undefined)}
            onPointerMove={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              const at = ((event.clientX - box.left) / box.width) * WIDTH;
              const distances = POINTS.map(({ words }) =>
                Math.abs(x(words) - at),
              );
              setActive(distances.indexOf(Math.min(...distances)));
            }}
          >
            {[0, 100_000, 200_000, 300_000, 400_000].map((bytes) => (
              <g key={bytes}>
                <line
                  x1={LEFT}
                  x2={RIGHT}
                  y1={y(bytes)}
                  y2={y(bytes)}
                  className="stroke-fd-border"
                  strokeWidth={1}
                />
                <text
                  x={LEFT - 6}
                  y={y(bytes) + 4}
                  textAnchor="end"
                  className="fill-fd-muted-foreground text-[16px] sm:text-[11px]"
                >
                  {kb(bytes)}
                </text>
              </g>
            ))}
            {[0, 10_000, 20_000, 30_000].map((words) => (
              <text
                key={words}
                x={x(words)}
                y={BOTTOM + 16}
                textAnchor="middle"
                className="fill-fd-muted-foreground text-[16px] sm:text-[11px]"
              >
                {count(words)}
              </text>
            ))}
            <text
              x={(LEFT + RIGHT) / 2}
              y={BOTTOM + 36}
              textAnchor="middle"
              className="fill-fd-muted-foreground text-[16px] sm:text-[11px]"
            >
              words replaced
            </text>
            {point && (
              <line
                x1={x(point.words)}
                x2={x(point.words)}
                y1={TOP}
                y2={BOTTOM}
                className="stroke-fd-muted-foreground"
                strokeWidth={1}
              />
            )}
            {SERIES.map(({ key, color, fill }) => (
              <g key={key}>
                <polyline
                  points={POINTS.map((p) => `${x(p.words)},${y(p[key])}`).join(
                    " ",
                  )}
                  fill="none"
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                  className={color}
                />
                {point && (
                  <circle
                    cx={x(point.words)}
                    cy={y(point[key])}
                    r={3}
                    className={`${fill} stroke-fd-background`}
                    strokeWidth={2}
                  />
                )}
              </g>
            ))}
            <text
              x={RIGHT}
              y={y(LAST.docnode) - 6}
              textAnchor="end"
              className="fill-fd-foreground text-[17px] font-semibold sm:text-[12px]"
            >
              ordered() {kb(LAST.docnode)}
            </text>
            <text
              x={RIGHT}
              y={y(LAST.crdt) - 6}
              textAnchor="end"
              className="fill-fd-foreground text-[17px] font-semibold sm:text-[12px]"
            >
              crdt() {kb(LAST.crdt)}
            </text>
            <text
              x={RIGHT}
              y={y(LAST.yjs) - 6}
              textAnchor="end"
              className="fill-fd-foreground text-[17px] font-semibold sm:text-[12px]"
            >
              Yjs {kb(LAST.yjs)}
            </text>
          </svg>
          {point && (
            <div
              className="bg-fd-popover text-fd-popover-foreground border-fd-border pointer-events-none absolute top-4 rounded-md border px-2 py-1 text-xs whitespace-nowrap shadow-md"
              style={
                point.words >= 15_000
                  ? { right: `${100 - (x(point.words) / WIDTH) * 100 + 2}%` }
                  : { left: `${(x(point.words) / WIDTH) * 100 + 2}%` }
              }
            >
              <div className="text-fd-muted-foreground">
                {count(point.words)} words replaced
              </div>
              {SERIES.map(({ key, name, dot }) => (
                <div key={key} className="flex items-center gap-2">
                  <span className={`h-0.5 w-3 ${dot}`} />
                  <strong>{kb(point[key])}</strong> {name}
                </div>
              ))}
            </div>
          )}
        </div>
        <details className="text-fd-muted-foreground mt-2 text-sm">
          <summary className="cursor-pointer">The numbers</summary>
          <table className="mt-2 w-full tabular-nums">
            <thead>
              <tr className="text-left">
                <th>Words replaced</th>
                <th>ordered()</th>
                <th>crdt()</th>
                <th>Yjs</th>
              </tr>
            </thead>
            <tbody>
              {POINTS.map((p) => (
                <tr key={p.words}>
                  <td>{count(p.words)}</td>
                  <td>{kb(p.docnode)}</td>
                  <td>{kb(p.crdt)}</td>
                  <td>{kb(p.yjs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-3">
            DocNode 0.6.0 and Yjs 13.6.29, uncompressed. Yjs uses its smallest
            format (V2), with garbage collection on and no undo manager. In each
            session someone opens the document and replaces 200 words in one
            area of the text. All three get the same edits. The academic paper
            is opened again every 2,000 edits.
          </p>
        </details>
      </figure>
    </div>
  );
}
