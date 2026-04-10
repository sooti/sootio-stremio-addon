/**
 * Test MKVDrama full streams pipeline via subprocess
 */
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const ENV = {
    ...process.env,
    MKVDRAMA_BROWSER_PROXY_URL: 'socks5://100.109.163.45:1080',
    MKVDRAMA_SOCKS5_ROTATION_ENABLED: 'false',
    MKVDRAMA_RESULT_CACHE_ENABLED: 'false',
    MKVDRAMA_CACHE_DISABLED: 'true',
    MKVDRAMA_USER_RATE_LIMIT_ENABLED: 'false',
    MKVDRAMA_EAGER_RESOLVE_ENABLED: 'false',
    MKVDRAMA_DIRECT_WORKER_ENABLED: 'false',
    DEBRID_HTTP_PROXY: '',
    DEBRID_PER_SERVICE_PROXIES: '',
};

async function testStreams(imdbId, type, season, episode) {
    console.log(`Testing: ${imdbId} (${type}${season ? ` S${season}` : ''}${episode ? `E${episode}` : ''})`);
    const script = `
        import { config } from 'dotenv'; config();
        globalThis.File = class File {};
        const { getMkvDramaStreams } = await import('./lib/http-streams/providers/mkvdrama/streams.js');
        const streams = await getMkvDramaStreams('${imdbId}', '${type}', ${season ? `'${season}'` : 'null'}, ${episode ? `'${episode}'` : 'null'}, { clientIp: '127.0.0.1' });
        console.log(JSON.stringify({ count: streams.length, streams: streams.slice(0, 5).map(s => ({ name: s.name, title: s.title, url: (s.url||'').substring(0, 80), needsResolution: s.needsResolution })) }));
        process.exit(0);
    `;

    try {
        const { stdout, stderr } = await execFileAsync(
            process.execPath,
            ['--max-old-space-size=2048', '--input-type=module', '-e', script],
            { cwd: process.cwd(), env: ENV, timeout: 180000, maxBuffer: 5 * 1024 * 1024 }
        );

        const lines = stdout.split('\n').filter(l => l.trim());
        const jsonLine = lines.reverse().find(l => l.startsWith('{'));
        if (!jsonLine) {
            // Show relevant stderr
            const relevantStderr = stderr.split('\n').filter(l =>
                l.includes('MKVDrama') || l.includes('MkvDrama') || l.includes('Error') || l.includes('error')
            ).slice(-15);
            console.log('No JSON output. Relevant log:');
            console.log(relevantStderr.join('\n'));
            return false;
        }

        const result = JSON.parse(jsonLine);
        console.log(`Found ${result.count} streams`);

        if (result.count === 0) {
            console.log('FAILED: No streams');
            return false;
        }

        for (const s of result.streams) {
            const titleFirstLine = (s.title || '').split('\n')[0];
            console.log(`  ${s.name} | ${titleFirstLine} | ${s.url}`);
        }
        return true;
    } catch (err) {
        // Check for segfault vs other errors
        if (err.signal === 'SIGSEGV') {
            console.log('SEGFAULT during import (puppeteer/chromium issue)');
        } else {
            console.log(`ERROR: ${err.message.split('\n')[0]}`);
        }
        if (err.stderr) {
            const mkvLines = err.stderr.split('\n').filter(l =>
                l.includes('MKVDrama') || l.includes('MkvDrama') || l.includes('Returning') || l.includes('COUNT')
            );
            if (mkvLines.length) console.log('MKV log:', mkvLines.slice(-10).join('\n'));
        }
        if (err.stdout) {
            const jsonLine = err.stdout.split('\n').reverse().find(l => l.startsWith('{'));
            if (jsonLine) {
                try {
                    const result = JSON.parse(jsonLine);
                    console.log(`Found ${result.count} streams (from error output)`);
                    return result.count > 0;
                } catch {}
            }
        }
        return false;
    }
}

console.log('=== MKVDrama Streams E2E Test ===');
console.log(`Proxy: socks5://100.109.163.45:1080`);
console.log('');

// tt33468872 = Silent Truth (series) - use IMDB ID if available
// For now test with a known movie
const test1 = await testStreams('tt0777837', 'movie', null, null);
console.log('');

console.log(`=== Results: Test1=${test1 ? 'PASS' : 'FAIL'} ===`);
process.exit(test1 ? 0 : 1);
