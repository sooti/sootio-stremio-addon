/**
 * Server-side kill-switch for HTTP streaming providers.
 *
 * DISABLED_HTTP_PROVIDERS is a comma-separated list of provider keys. Matching is
 * case-insensitive and ignores separators, so `HDHub4u`, `hdhub4u`, `hd-hub4u` and
 * `HD_HUB4U` all name the same provider. A provider listed here is skipped even when
 * the user's saved addon config enables it: the server-side override always wins.
 *
 * Example: DISABLED_HTTP_PROVIDERS=hdhub4u,animeflix,moviesdrive,mkvbase
 *
 * Parsed once at module load (per worker process). The warning below is emitted at
 * startup only, never per request.
 */

const KNOWN_PROVIDERS = new Set([
  '4khdhub',
  'hdhub4u',
  'uhdmovies',
  'moviesdrive',
  'mkvcinemas',
  'mallumv',
  'cinedoze',
  'vixsrc',
  'moviesmod',
  'moviesleech',
  'animeflix',
  '111477',
  'xdmovies',
  'pixeldrain',
  'mkvbase',
  'vadapav',
  'internetarchive',
  'mkvdrama'
]);

function normalizeProviderKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const DISABLED_HTTP_PROVIDERS = new Set(
  String(process.env.DISABLED_HTTP_PROVIDERS || '')
    .split(',')
    .map(normalizeProviderKey)
    .filter(Boolean)
);

if (DISABLED_HTTP_PROVIDERS.size > 0) {
  const disabled = [...DISABLED_HTTP_PROVIDERS].sort();
  console.error(
    `[HTTP-PROVIDERS] DISABLED_HTTP_PROVIDERS kill-switch active: ${disabled.join(', ')} ` +
    '(server-side override — skipped even if enabled in user config)'
  );
  const unknown = disabled.filter(key => !KNOWN_PROVIDERS.has(key));
  if (unknown.length > 0) {
    console.error(
      `[HTTP-PROVIDERS] DISABLED_HTTP_PROVIDERS contains unknown provider key(s): ${unknown.join(', ')} ` +
      `(accepted: ${[...KNOWN_PROVIDERS].sort().join(', ')})`
    );
  }
}

/** True when the provider was disabled server-side via DISABLED_HTTP_PROVIDERS. */
export function isHttpProviderDisabled(provider) {
  return DISABLED_HTTP_PROVIDERS.has(normalizeProviderKey(provider));
}

/** Snapshot of the active kill-switch entries, for diagnostics. */
export function getDisabledHttpProviders() {
  return [...DISABLED_HTTP_PROVIDERS];
}
