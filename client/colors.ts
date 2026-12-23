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
