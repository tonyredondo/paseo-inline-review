function rgb(color: string) {
  if (!/^#[a-f0-9]{6}$/i.test(color)) return null;
  const n = parseInt(color.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

export function withAlpha(color: string, alpha: number) {
  const values = rgb(color);
  return values ? `rgba(${values.join(", ")}, ${alpha})` : color;
}

function luminance(values: number[]) {
  const [r, g, b] = values.map(value => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function mix(base: number[], tint: number[], strength: number) {
  return "#" + base.map((value, i) =>
    Math.round(value + (tint[i] - value) * strength).toString(16).padStart(2, "0"),
  ).join("");
}

/** Sender colors stay distinct from the host accent used on direct replies. */
export function messageColors(role: "user" | "review" | "peer", surface: string) {
  const color = role === "peer" ? "#8654e6" : "#2585f5";
  const base = rgb(surface);
  if (!base) return { background: surface, badge: surface, ink: color, border: color };
  const tint = rgb(color)!;
  const dark = luminance(base) < 0.18;
  const strength = role === "user" ? (dark ? 0.09 : 0.055) : (dark ? 0.17 : 0.09);
  const background = mix(base, tint, strength);
  const badge = role === "user" ? background : mix(base, tint, dark ? 0.31 : 0.17);
  const ink = readableInk(role === "review" ? (dark ? "#58a6ff" : "#175caa") : color, badge);
  const quote = role === "review" ? readableInk(dark ? "#b1bfce" : "#515d6b", background) : undefined;
  return { background, badge, ink, quote, border: mix(rgb(background)!, rgb(ink)!, 0.35) };
}

/** Keep plain prompts in the same blue on native and host-rendered rows. */
export function outgoingColors(colors: { surface1: string; foregroundMuted: string }) {
  const { background, ink } = messageColors("user", colors.surface1);
  return { background, ink, muted: readableInk(colors.foregroundMuted, background) };
}

/** The badge and pressed row are the strongest tint behind small text.
 * Use a solid fill so hovering the heading cannot tint the badge twice. */
export function readingColors({ surface1, accent, foregroundMuted }: {
  surface1: string; accent: string; foregroundMuted: string;
}) {
  const base = rgb(surface1), tint = rgb(accent);
  const badge = base && tint ? mix(base, tint, 0.1) : surface1;
  const hover = base && tint ? mix(base, tint, 0.05) : surface1;
  return { ink: readableInk(accent, badge), badge, hover, muted: readableInk(foregroundMuted, badge) };
}

// The host accent is a button fill. On some themes it is too close to the
// surface for text. Preserve its hue and leave readable pairs untouched.
export function readableInk(color: string, surface: string) {
  const ink = rgb(color);
  const background = rgb(surface);
  if (!ink || !background) return color;
  const base = luminance(background) + 0.05;
  const target = 1.05 / base > base / 0.05 ? 255 : 0;
  let result = ink;
  for (let step = 1; step <= 8; step++) {
    const current = luminance(result) + 0.05;
    if (Math.max(current / base, base / current) >= 4.5) break;
    result = ink.map(c => Math.round(c + (target - c) * step / 8));
  }
  return result === ink ? color : `#${result.map(c => c.toString(16).padStart(2, "0")).join("")}`;
}
