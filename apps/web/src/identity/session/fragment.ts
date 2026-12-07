// F-154: reads a token from the URL fragment and removes the fragment from the address bar (D-11).

/** `t`, `h` or `e` from `location.hash`; the fragment is cleared whether or not the key is there. */
export function readFragmentToken(key: "t" | "h" | "e"): string | null {
  const hash = location.hash;
  const value = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash).get(key);
  if (hash !== "") history.replaceState(null, "", location.pathname + location.search);
  return value;
}

/** Several fragment values at once (`readFragmentToken` clears the fragment on each call). */
export function readFragmentValues<K extends string>(keys: readonly K[]): Record<K, string | null> {
  const hash = location.hash;
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  if (hash !== "") history.replaceState(null, "", location.pathname + location.search);
  return Object.fromEntries(keys.map((k) => [k, params.get(k)])) as Record<K, string | null>;
}
