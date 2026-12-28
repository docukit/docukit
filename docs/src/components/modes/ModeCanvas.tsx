import { useEffect, useRef } from "react";
import { planet } from "./planet";

const MORPH_MS = 1500;
/** The code changes first, and the art follows it. */
const DELAY_MS = 650;

/** Draws only while it is on screen: nothing runs during the load of the page. */
export function ModeCanvas(props: { isCrdt: boolean; className?: string }) {
  const { isCrdt, className } = props;
  const ref = useRef<HTMLCanvasElement>(null);
  const morph = useRef({ p: 0, from: 0, to: 0, start: 0 });
  const paintRef = useRef<(now: number) => void>(undefined);

  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let draw: ReturnType<typeof planet> | undefined;
    let size = { w: 0, h: 0 };
    let frame = 0;

    const paint = (now: number) => {
      const { w, h } = size;
      if (!draw || !w || !h) return;
      const m = morph.current;
      const k = calm ? 1 : Math.min(1, Math.max(0, (now - m.start) / MORPH_MS));
      const eased = k < 0.5 ? 4 * k ** 3 : 1 - (2 - 2 * k) ** 3 / 2;
      m.p = m.from + (m.to - m.from) * eased;
      context.clearRect(0, 0, w, h);
      draw(context, w, h, calm ? 1.2 : now / 1000, m.p);
    };
    paintRef.current = paint;

    const loop = (now: number) => {
      paint(now);
      frame = requestAnimationFrame(loop);
    };
    const visible = new IntersectionObserver(([entry]) => {
      cancelAnimationFrame(frame);
      if (!entry.isIntersecting) return;
      draw ??= planet();
      if (calm) paint(0);
      else frame = requestAnimationFrame(loop);
    });
    const resized = new ResizeObserver(([entry]) => {
      const { width: w, height: h } = entry.contentRect;
      const dpr = Math.min(2, devicePixelRatio);
      size = { w, h };
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(performance.now());
    });
    visible.observe(canvas);
    resized.observe(canvas);
    return () => {
      cancelAnimationFrame(frame);
      visible.disconnect();
      resized.disconnect();
    };
  }, []);

  useEffect(() => {
    const { p, to } = morph.current;
    const next = isCrdt ? 1 : 0;
    if (to === next) return;
    const now = performance.now();
    morph.current = { p, from: p, to: next, start: now + DELAY_MS };
    paintRef.current?.(now);
  }, [isCrdt]);

  return <canvas ref={ref} aria-hidden className={className} />;
}
