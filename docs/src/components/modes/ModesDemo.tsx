"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { ModeCanvas } from "./ModeCanvas";

type Mode = "ordered" | "crdt";
type Token = { content: string; color?: string };

const HOLD_MS = 5200;
const MODES: { name: Mode; says: string; active: string }[] = [
  {
    name: "ordered",
    says: "Your server orders the changes. Documents stay compact.",
    active: "bg-emerald-400 text-slate-950",
  },
  {
    name: "crdt",
    says: "Peers sync in any order. No server needed.",
    active: "bg-blue-400 text-slate-950",
  },
];

export function ModesDemo({ lines }: { lines: Token[][] }) {
  const ref = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<Mode>("ordered");
  const [picked, setPicked] = useState(false);

  // Alternates the mode while it is on screen, until someone picks one
  useEffect(() => {
    const section = ref.current;
    if (!section || picked) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let timer: number | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      window.clearInterval(timer);
      if (!entry.isIntersecting) return;
      timer = window.setInterval(
        () => setMode((m) => (m === "ordered" ? "crdt" : "ordered")),
        HOLD_MS,
      );
    });
    observer.observe(section);
    return () => {
      window.clearInterval(timer);
      observer.disconnect();
    };
  }, [picked]);

  return (
    <section
      ref={ref}
      className="mx-auto grid max-w-6xl items-center gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]"
    >
      <div className="flex min-w-0 flex-col gap-7">
        <h2 className="text-3xl leading-[1.08] font-black tracking-tight text-balance text-slate-50 md:text-[2.625rem]">
          {/* U+2011: a hyphen that does not break the line */}
          CRDT or server‑optimized? Choose with{" "}
          <span className="bg-linear-to-r from-blue-400 to-emerald-500 bg-clip-text whitespace-nowrap text-transparent">
            one line of code
          </span>
          .
        </h2>

        <div className="rounded-xl border border-white/10 bg-slate-800 py-5 font-mono text-[12.5px] leading-7 font-medium whitespace-pre text-[#d4d4d4] sm:text-base sm:leading-7 lg:leading-8">
          {lines.map((line, i) => (
            <div
              key={i}
              className={cn(
                "px-4 transition-[background-color,box-shadow] duration-500 sm:px-5",
                line.some(isModeToken) &&
                  (mode === "ordered"
                    ? "bg-emerald-400/15 shadow-[inset_3px_0_var(--color-emerald-400)]"
                    : "bg-blue-400/15 shadow-[inset_3px_0_var(--color-blue-400)]"),
              )}
            >
              {line.map((token, j) => (
                <span key={j} style={{ color: token.color }}>
                  {isModeToken(token) ? (
                    <TypedMode mode={mode} />
                  ) : (
                    token.content
                  )}
                </span>
              ))}
            </div>
          ))}
        </div>

        <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-4">
          <div className="flex shrink-0 rounded-full border border-white/10 bg-white/5 p-1">
            {MODES.map(({ name, active }) => (
              <button
                key={name}
                type="button"
                aria-pressed={name === mode}
                onClick={() => {
                  setPicked(true);
                  setMode(name);
                }}
                className={cn(
                  "cursor-pointer rounded-full px-4 py-2 font-mono text-sm font-semibold transition-colors",
                  name === mode
                    ? active
                    : "text-slate-400 hover:text-slate-200",
                )}
              >
                {name}()
              </button>
            ))}
          </div>
          {/* Both texts take the same place, so a change of mode moves nothing */}
          <p className="grid items-center text-[15px] leading-snug text-balance text-slate-400">
            {MODES.map(({ name, says }) => (
              <span
                key={name}
                aria-hidden={name !== mode}
                className={cn(
                  "transition-opacity duration-500 [grid-area:1/1]",
                  name !== mode && "opacity-0",
                )}
              >
                {says}
              </span>
            ))}
          </p>
        </div>
      </div>
      <ModeCanvas
        isCrdt={mode === "crdt"}
        className="h-[340px] w-full mask-[radial-gradient(closest-side,black_80%,transparent)] sm:h-[460px] lg:h-[580px]"
      />
    </section>
  );
}

const isModeToken = (token: Token) => token.content === "ordered";

/** Deletes the old mode and types the new one, letter by letter. */
function TypedMode({ mode }: { mode: Mode }) {
  const [text, setText] = useState<string>(mode);

  useEffect(() => {
    if (text === mode) return;
    const next = mode.startsWith(text)
      ? mode.slice(0, text.length + 1)
      : text.slice(0, -1);
    const timer = setTimeout(() => setText(next), 55);
    return () => clearTimeout(timer);
  }, [text, mode]);

  return (
    <>
      {text}
      <span className="-mx-px inline-block h-[1.2em] w-0.5 animate-pulse bg-slate-50 align-[-0.2em]" />
    </>
  );
}
