/**
 * HubCloud mirror rotation.
 *
 * HubCloud rotates domains often; posts on source sites (CineDoze, MoviesLeech, ...)
 * keep linking the old ones long after they stop resolving. The /drive/<id> and
 * /video/<id> paths are identical across mirrors, so a link on a dead host can be
 * served by swapping in a live host instead of being dropped.
 *
 * Verified 2026-11-15 from the sootio container: hubcloud.foo / hubcloud.cx are
 * NXDOMAIN, hubcloud.fit resolves but times out; hubcloud.one and hubcloud.ist 301 to
 * hubcloud.pw, which serves the same /drive/<id> page directly (no CF challenge).
 *
 * Override with HUBCLOUD_LIVE_HOST and HUBCLOUD_DEAD_HOSTS (comma-separated) when
 * the mirror rotates again.
 */

const DEFAULT_LIVE_HOST = 'hubcloud.pw';
const DEFAULT_DEAD_HOSTS = ['hubcloud.foo', 'hubcloud.cx', 'hubcloud.fit'];

function parseHostList(value) {
    return String(value || '')
        .split(',')
        .map(h => h.trim().toLowerCase())
        .filter(Boolean);
}

export const HUBCLOUD_LIVE_HOST = (process.env.HUBCLOUD_LIVE_HOST || DEFAULT_LIVE_HOST).trim().toLowerCase();
export const HUBCLOUD_DEAD_HOSTS = new Set(
    (process.env.HUBCLOUD_DEAD_HOSTS ? parseHostList(process.env.HUBCLOUD_DEAD_HOSTS) : DEFAULT_DEAD_HOSTS)
        .filter(h => h !== HUBCLOUD_LIVE_HOST)
);

/**
 * Rewrite a URL on a known-dead HubCloud mirror to the live mirror, keeping the path,
 * query and anything appended after it (stream hints) byte-for-byte. String-level on
 * purpose: re-serialising through `new URL()` would re-encode appended hint markers.
 * Non-HubCloud and live-host URLs are returned unchanged.
 * @param {string} url
 * @returns {string}
 */
export function rewriteDeadHubcloudUrl(url) {
    if (!url || typeof url !== 'string') return url;
    const match = url.match(/^(https?:\/\/)(?:www\.)?([^/?#:]+)(?=[/?#:]|$)/i);
    if (!match) return url;
    const host = match[2].toLowerCase();
    if (!HUBCLOUD_DEAD_HOSTS.has(host)) return url;
    return `${match[1]}${HUBCLOUD_LIVE_HOST}${url.slice(match[0].length)}`;
}

export default { rewriteDeadHubcloudUrl, HUBCLOUD_LIVE_HOST, HUBCLOUD_DEAD_HOSTS };
