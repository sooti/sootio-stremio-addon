/**
 * One-exit Tor HTTP client.
 *
 * The shared rotating Tor proxy load-balances every TCP connection across
 * several independent Tor circuits. Some sites bind tokens/cookies to the
 * egress IP, so a multi-hop flow (api -> embed -> playlist) must reuse one
 * circuit. This client opens a single CONNECT tunnel through the rotating
 * HTTP proxy and keeps the TLS connection alive for all requests.
 */

import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';

export function createStickyTorClient(proxyUrl, targetHost) {
    const proxy = new URL(proxyUrl);
    const proxyHost = proxy.hostname;
    const proxyPort = parseInt(proxy.port || (proxy.protocol === 'https:' ? '443' : '80'), 10);
    const targetPort = 443;
    let agent = null;

    class StickyAgent extends https.Agent {
        constructor() {
            super({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
        }
        createConnection(options, callback) {
            const socket = net.connect(proxyPort, proxyHost, () => {
                socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nProxy-Connection: keep-alive\r\n\r\n`);
            });
            let buf = '';
            const onData = (chunk) => {
                buf += chunk.toString('latin1');
                const idx = buf.indexOf('\r\n\r\n');
                if (idx === -1) return;
                socket.removeListener('data', onData);
                const status = buf.split('\r\n')[0];
                if (!/ 200 /.test(status)) {
                    socket.destroy();
                    callback(new Error(`CONNECT failed: ${status}`));
                    return;
                }
                const rest = buf.slice(idx + 4);
                if (rest.length) socket.unshift(Buffer.from(rest, 'latin1'));
                const tlsSock = tls.connect({ socket, servername: targetHost, ALPNProtocols: ['http/1.1'] });
                tlsSock.once('secureConnect', () => callback(null, tlsSock));
                tlsSock.once('error', err => callback(err));
            };
            socket.on('data', onData);
            socket.once('error', err => callback(err));
            socket.setTimeout(30000, () => socket.destroy(new Error('proxy CONNECT timeout')));
        }
    }

    agent = new StickyAgent();

    const get = (url, headers = {}, timeout = 25000) => new Promise((resolve, reject) => {
        let parsed;
        try { parsed = new URL(url); } catch (err) { reject(err); return; }
        if (parsed.hostname !== targetHost) {
            reject(new Error(`sticky client bound to ${targetHost}, got ${parsed.hostname}`));
            return;
        }
        const req = https.request({
            hostname: parsed.hostname,
            path: parsed.pathname + parsed.search,
            method: 'GET',
            agent,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                'Accept-Language': 'en-US,en;q=0.9',
                ...headers
            }
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8')
            }));
        });
        req.on('error', reject);
        req.setTimeout(timeout, () => req.destroy(new Error(`request timeout for ${url}`)));
        req.end();
    });

    const destroy = () => {
        try { agent.destroy(); } catch { /* ignore */ }
    };

    return { get, destroy };
}
