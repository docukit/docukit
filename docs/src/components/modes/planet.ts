/** Draws one frame. `t` is in seconds. `p` goes from 0, `ordered()`, to 1, `crdt()`. */
type Draw = (
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  p: number,
) => void;
type RGB = [number, number, number];
type V3 = [number, number, number];

const EMERALD: RGB = [52, 211, 153];
const BLUE: RGB = [96, 165, 250];
const TAU = Math.PI * 2;
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const smooth = (a: number, b: number, x: number) => {
  const k = clamp((x - a) / (b - a));
  return k * k * (3 - 2 * k);
};
const mix = (a: RGB, b: RGB, k: number): RGB => [
  lerp(a[0], b[0], k),
  lerp(a[1], b[1], k),
  lerp(a[2], b[2], k),
];
const css = (c: RGB, a = 1) =>
  `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a.toFixed(3)})`;
const rand = (n: number) => {
  const x = Math.sin(n * 127.1 + 11.7) * 43758.5453;
  return x - Math.floor(x);
};
const glow = (
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: RGB,
  a: number,
) => {
  if (a <= 0.004 || r <= 0) return;
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, css(color, a));
  g.addColorStop(0.35, css(color, a * 0.35));
  g.addColorStop(1, css(color, 0));
  c.fillStyle = g;
  c.fillRect(x - r, y - r, r * 2, r * 2);
};
const disc = (
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  fill: string,
) => {
  c.fillStyle = fill;
  c.beginPath();
  c.arc(x, y, Math.max(0, r), 0, TAU);
  c.fill();
};

/** Planet: a solar system whose planets close into a globe with no center. */
export const planet = (): Draw => {
  const rings = [
    { r: 0.62, n: 8, s: 0.2 },
    { r: 0.98, n: 14, s: 0.13 },
    { r: 1.36, n: 20, s: 0.09 },
  ];
  const orbit = rings.flatMap((ring) =>
    Array.from({ length: ring.n }, (_, i) => ({
      ...ring,
      a: (i / ring.n) * TAU + ring.r * 3,
    })),
  );
  const N = orbit.length;
  const globe = orbit.map((_, i): V3 => {
    const y = 1 - (2 * (i + 0.5)) / N;
    const r = Math.sqrt(1 - y * y);
    const a = i * Math.PI * (3 - Math.sqrt(5));
    return [Math.cos(a) * r, y, Math.sin(a) * r];
  });
  const d2 = (a: V3, b: V3) =>
    (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
  const near = globe.map(() => new Set<number>());
  globe.forEach((g, i) =>
    globe
      .map((o, j) => ({ j, d: d2(g, o) }))
      .sort((a, b) => a.d - b.d)
      .slice(1, 5)
      .forEach(({ j }) => {
        near[i].add(j);
        near[j].add(i);
      }),
  );
  // A change in crdt() spreads from peer to peer: hops from the author.
  const spread = (from: number) => {
    const hops = Array<number>(N).fill(-1);
    const parent = Array<number>(N).fill(-1);
    hops[from] = 0;
    const queue = [from];
    for (const i of queue)
      for (const j of near[i])
        if (hops[j] === -1) {
          hops[j] = hops[i] + 1;
          parent[j] = i;
          queue.push(j);
        }
    return { hops, parent };
  };
  const spreads = Array.from({ length: N }, (_, i) => spread(i));

  return (c, w, h, t, p) => {
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w / 3.5, h / 2.35);
    const turn = t * 0.16;
    const pts = orbit.map((o, i) => {
      const k = smooth(0, 1, clamp(p * 1.5 - rand(i) * 0.5));
      const a = o.a + t * o.s;
      const ox = Math.cos(a) * o.r;
      const oz = Math.sin(a) * o.r;
      const tilt = 0.5;
      const roll = -0.16;
      const oy = oz * Math.sin(tilt);
      const g = globe[i];
      const gx = g[0] * Math.cos(turn) + g[2] * Math.sin(turn);
      const gz = g[2] * Math.cos(turn) - g[0] * Math.sin(turn);
      const gy = g[1] * 0.94 - gz * 0.34;
      const x = lerp(ox * Math.cos(roll) - oy * Math.sin(roll), gx * 1.06, k);
      const y = lerp(ox * Math.sin(roll) + oy * Math.cos(roll), gy * 1.06, k);
      const z = lerp(oz * Math.cos(tilt), gz * 0.94 + g[1] * 0.34, k);
      const s = 3.6 / (3.6 - z);
      return { x: cx + x * R * s, y: cy + y * R * s, z, s };
    });
    const color = (i: number) =>
      mix(EMERALD, BLUE, smooth(cx - R * 1.1, cx + R * 1.1, pts[i].x));

    const cycle = t / 3.6;
    const author = Math.floor(rand(Math.floor(cycle) + 3) * N);
    const f = cycle % 1;
    const front = f * 8.5;
    const s = spreads[author];
    const lit = pts.map((_, i) => {
      const o =
        i === author
          ? 1 - smooth(0, 0.35, f)
          : f > 0.68
            ? 1 - smooth(0.68, 1, f)
            : 0;
      const m = front > s.hops[i] ? 1 - smooth(0, 2.4, front - s.hops[i]) : 0;
      return lerp(o, m, p);
    });

    c.globalCompositeOperation = "lighter";
    glow(c, cx - R * 0.5, cy, R * 1.7, EMERALD, 0.1);
    glow(c, cx + R * 0.5, cy, R * 1.7, BLUE, 0.12);

    const star = 1 - smooth(0.05, 0.7, p);
    if (star > 0) {
      rings.forEach((ring) => {
        c.strokeStyle = css(mix(EMERALD, BLUE, ring.r / 1.5), 0.3 * star);
        c.lineWidth = 1;
        c.beginPath();
        for (let k = 0; k <= 90; k++) {
          const a = (k / 90) * TAU;
          const ox = Math.cos(a) * ring.r;
          const oz = Math.sin(a) * ring.r;
          const oy = oz * Math.sin(0.5);
          const q = 3.6 / (3.6 - oz * Math.cos(0.5));
          const x = ox * Math.cos(-0.16) - oy * Math.sin(-0.16);
          const y = ox * Math.sin(-0.16) + oy * Math.cos(-0.16);
          c.lineTo(cx + x * R * q, cy + y * R * q);
        }
        c.stroke();
      });
      pts.forEach((q, i) => {
        const g = c.createLinearGradient(cx, cy, q.x, q.y);
        g.addColorStop(0, css(EMERALD, 0.5 * star));
        g.addColorStop(1, css(color(i), (0.12 + lit[i] * 0.5) * star));
        c.strokeStyle = g;
        c.lineWidth = 0.9;
        c.beginPath();
        c.moveTo(cx, cy);
        c.lineTo(q.x, q.y);
        c.stroke();
      });
      const dot = (i: number, k: number, r: number) => {
        const q = pts[i];
        const x = lerp(q.x, cx, k);
        const y = lerp(q.y, cy, k);
        glow(c, x, y, r * 5, EMERALD, 0.8 * star);
        disc(c, x, y, r, css([236, 253, 245], star));
      };
      if (f < 0.34) dot(author, smooth(0, 0.34, f), 3.4);
      if (f > 0.42 && f < 0.7)
        pts.forEach((_, i) => dot(i, 1 - smooth(0.42, 0.7, f), 2));
    }

    const mesh = smooth(0.4, 1, p);
    if (mesh > 0) {
      near.forEach((set, i) =>
        set.forEach((j) => {
          if (j < i) return;
          const a = pts[i];
          const b = pts[j];
          const depth = clamp(((a.z + b.z) / 2 + 1.1) / 2.1);
          const hot = Math.min(lit[i], lit[j]);
          const g = c.createLinearGradient(a.x, a.y, b.x, b.y);
          const o = (0.07 + depth * 0.42 + hot * 0.5) * mesh;
          g.addColorStop(0, css(color(i), o));
          g.addColorStop(1, css(color(j), o));
          c.strokeStyle = g;
          c.lineWidth = 0.6 + depth * 0.9 + hot;
          c.beginPath();
          c.moveTo(a.x, a.y);
          c.lineTo(b.x, b.y);
          c.stroke();
        }),
      );
      pts.forEach((b, j) => {
        const from = s.parent[j];
        const k = front - (s.hops[j] - 1);
        if (from < 0 || k <= 0 || k >= 1) return;
        const a = pts[from];
        const x = lerp(a.x, b.x, k);
        const y = lerp(a.y, b.y, k);
        const depth = clamp((b.z + 1.2) / 2);
        glow(c, x, y, 13, BLUE, 0.8 * mesh * depth);
        disc(c, x, y, 2.2, css([239, 246, 255], mesh * depth));
      });
    }

    pts.forEach((q, i) => {
      const depth = lerp(clamp((q.z + 1.9) / 2.4), clamp((q.z + 1.1) / 1.8), p);
      const r = (2.6 + depth * 3.4) * q.s;
      glow(
        c,
        q.x,
        q.y,
        r * (3.4 + lit[i] * 4),
        color(i),
        0.3 * depth + lit[i] * 0.6,
      );
    });
    c.globalCompositeOperation = "source-over";
    if (star > 0) {
      const beat = 1 + 0.12 * Math.exp(-(((f - 0.38) / 0.05) ** 2));
      const r = R * 0.235 * star * beat;
      c.globalCompositeOperation = "lighter";
      glow(c, cx, cy, r * 4.2, EMERALD, 0.55 * star);
      c.globalCompositeOperation = "source-over";
      const g = c.createRadialGradient(
        cx - r * 0.35,
        cy - r * 0.4,
        r * 0.05,
        cx,
        cy,
        r,
      );
      g.addColorStop(0, "#ecfdf5");
      g.addColorStop(0.3, "#6ee7b7");
      g.addColorStop(1, "#059669");
      c.globalAlpha = smooth(0, 0.3, star);
      c.beginPath();
      c.fillStyle = g;
      c.arc(cx, cy, r, 0, TAU);
      c.fill();
      c.globalAlpha = 1;
    }
    [...pts.keys()]
      .sort((a, b) => pts[a].z - pts[b].z)
      .forEach((i) => {
        const q = pts[i];
        const depth = lerp(
          clamp((q.z + 1.9) / 2.4),
          clamp((q.z + 1.1) / 1.8),
          p,
        );
        const r = (2 + depth * 3.2) * q.s * (1 + lit[i] * 0.5);
        const base = mix([15, 35, 70], color(i), 0.25 + depth * 0.75);
        disc(c, q.x, q.y, r, css(mix(base, [255, 255, 255], lit[i] * 0.8)));
      });
  };
};
