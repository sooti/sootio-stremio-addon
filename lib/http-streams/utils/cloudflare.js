/**
 * Shared Cloudflare challenge detection for http-streams providers.
 *
 * Cloudflare's "Just a moment..." interstitial does not reliably contain the
 * capitalised word "Cloudflare" — the current template only references the
 * lowercase `challenges.cloudflare.com` script host. Literal, case-sensitive
 * checks like `body.includes('Cloudflare')` therefore miss the challenge and the
 * provider never falls back to FlareSolverr. Always match case-insensitively on
 * several independent markers.
 */

const CHALLENGE_MARKERS = [
    'just a moment',
    'challenges.cloudflare.com',
    'cf_chl',
    'challenge-platform',
    'cf-turnstile',
    'cf-mitigated',
    'verify_turnstile',
    'enable javascript and cookies to continue',
    'attention required! | cloudflare'
];

/**
 * @param {string} body - Response body
 * @param {number|null} statusCode - Response status (optional)
 * @returns {boolean} True when the response is a Cloudflare challenge/interstitial
 */
export function isCloudflareChallenge(body = '', statusCode = null) {
    const lower = String(body || '').toLowerCase();
    if (lower && CHALLENGE_MARKERS.some(marker => lower.includes(marker))) {
        return true;
    }
    // A bare 403/503 that still names Cloudflare is a block page we can try to solve.
    if ((statusCode === 403 || statusCode === 503) && lower.includes('cloudflare')) {
        return true;
    }
    return false;
}

export default { isCloudflareChallenge };
