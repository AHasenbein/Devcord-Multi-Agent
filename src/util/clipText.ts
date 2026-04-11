/**
 * Truncate a string for Discord / logs / prompts. Uses code-point iteration so
 * surrogate pairs are not split mid-character.
 */
export function clipText(text: string, maxChars: number, ellipsis = "…"): string {
  const t = text.trim();
  if (maxChars <= 0) {
    return "";
  }
  const chars = [...t];
  if (chars.length <= maxChars) {
    return t;
  }
  const slice = chars.slice(0, maxChars - ellipsis.length);
  return slice.join("") + ellipsis;
}
