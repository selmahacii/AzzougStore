/**
 * Extends (or trims) the per-item variant selection of a landing page to
 * `count` items, preselecting the first option of each group — and that
 * option's first sub-variant — for every item added.
 *
 * Pure, so the server render and the browser start from the same selection.
 */
export function extendVariantSelection(
  variants: any[] | null | undefined,
  current: any[],
  count: number,
): any[] {
  if (!variants || variants.length === 0) return current;
  if (current.length === count) return current;

  const firstByGroup = new Map<string, any>();
  for (const v of variants) {
    if (!firstByGroup.has(v.name)) firstByGroup.set(v.name, v);
  }

  const next = current.slice(0, count);
  while (next.length < count) {
    const selection: Record<string, any> = {};
    for (const [name, variant] of firstByGroup) {
      selection[name] = variant;
      const firstSub = variant.sub_variants?.[0];
      if (firstSub) selection[firstSub.name] = firstSub;
    }
    next.push(selection);
  }
  return next;
}
