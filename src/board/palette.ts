// Agent colour helper used by src/board/colors.ts.
// Extracted from the live board so colors compile without the owner web app.
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
export const PALETTE: readonly string[] = ["#7cc4ff", "#ffd27c", "#7fd99a", "#f29ad0", "#c4a7ff", "#ffa37c", "#6fe0dc", "#f0b35a", "#9ad0ff", "#d9e07c"];
export function agentColor(name: string): string {
  return PALETTE[fnv1a(String(name || "").toLowerCase()) % PALETTE.length];
}
