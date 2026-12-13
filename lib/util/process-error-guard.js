/**
 * Classifies process-level errors that are expected from socket teardown.
 *
 * Proxy/SOCKS connections and keep-alive pools churn constantly under load. When an
 * upstream proxy drops a connection mid-response, Node can surface an uncaught
 * `read EINVAL` (ERR_INTERNAL_ASSERTION) or a plain ECONNRESET/EPIPE from an internal
 * stream that no caller owns anymore. The global handlers keep the process alive, but
 * logging these at CRITICAL level makes a healthy worker look like it is crashing
 * (and they were the dominant line in production logs: one per torn-down proxy socket).
 *
 * These are teardown artifacts, not request failures — callers already get a rejected
 * promise from the request that owned the socket.
 */

const BENIGN_CODES = new Set([
    'EINVAL',
    'ECONNRESET',
    'EPIPE',
    'ERR_STREAM_PREMATURE_CLOSE',
    'ERR_STREAM_DESTROYED',
    'ERR_SOCKET_CLOSED',
    'ERR_INTERNAL_ASSERTION',
    'ETIMEDOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_CLOSED'
]);

const BENIGN_MESSAGE_PATTERNS = [
    /read EINVAL/i,
    /write EINVAL/i,
    /aborted/i,
    /socket hang up/i,
    /premature close/i,
    /stream (?:is )?(?:destroyed|closed)/i,
    /client (?:destroys|aborts)? ?connection/i
];

export function isBenignSocketError(error) {
    if (!error) return false;
    const code = error.code || error.cause?.code || '';
    if (code && BENIGN_CODES.has(String(code).toUpperCase())) return true;
    const message = String(error.message || error || '');
    return BENIGN_MESSAGE_PATTERNS.some(pattern => pattern.test(message));
}

/**
 * Inspect an uncaughtException argument: keep-alive proxies use `EPIPE` on writes to a
 * socket the peer already closed, which iOS/Node expose as EINVAL. Guard against the
 * case where the thrown value is not an Error at all.
 */
export function describeProcessError(error) {
    if (!error) return { benign: false, message: 'unknown error' };
    const message = error.message || String(error);
    return { benign: isBenignSocketError(error), message };
}
