/** `text` cut to `max` characters plus a marker, or unchanged when it already fits; a cut inside
 * an emoji drops its first half too. */
export function truncateWithEllipsis(text: string, max: number, marker = '...'): string {
  return text.length > max
    ? `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}${marker}`
    : text;
}
