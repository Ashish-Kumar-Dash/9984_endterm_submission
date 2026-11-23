/**
 * Drops the oldest entries of `map` (insertion order) until it holds at most `max`, skipping any that `keep` protects.
 * Protected entries stay even past `max`, so what `keep` protects must stay small by itself.
 */
export function dropOldest<K, V>(map: Map<K, V>, max: number, keep: (key: K, value: V) => boolean): void {
  for (const [key, value] of map) {
    if (map.size <= max) return;
    if (!keep(key, value)) map.delete(key);
  }
}
