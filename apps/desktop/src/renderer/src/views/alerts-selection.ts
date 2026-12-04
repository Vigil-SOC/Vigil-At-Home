/** Which list an alert opened by link belongs to, once both lists are loaded. */
export function tabFor(
  id: string | undefined,
  open: readonly { id: string }[] | undefined,
  resolved: readonly { id: string }[] | undefined,
): 'open' | 'resolved' | undefined {
  if (!id || !open || !resolved) return undefined;
  if (open.some((a) => a.id === id)) return 'open';
  if (resolved.some((a) => a.id === id)) return 'resolved';
  return undefined;
}

/**
 * The alert the detail pane shows:
 * - If `selected` is in the active `list`, show it.
 * - If `selected` is in `other` (e.g. an open alert just resolved, or user switched tabs),
 *   advance to the first alert in the active `list`.
 * - If `selected` was explicitly linked and isn't in either top-200 list (an older alert),
 *   keep `selected` so the detail pane fetches it directly instead of substituting an unrelated alert.
 * - With no `selected`, show the first alert in the active `list`.
 */
export function shownAlert(
  selected: string | undefined,
  list: readonly { id: string }[],
  other: readonly { id: string }[] = [],
): string | undefined {
  if (!selected) return list[0]?.id;
  if (list.some((a) => a.id === selected)) return selected;
  if (other.some((a) => a.id === selected)) return list[0]?.id;
  return selected;
}
