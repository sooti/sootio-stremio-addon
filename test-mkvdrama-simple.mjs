/**
 * Simple MKVDrama E2E Test
 */

import { config } from 'dotenv';
config();

// Set configuration
process.env.MKVDRAMA_DIRECT_PROXY_URL = 'http://100.104.177.44:3128';
process.env.MKVDRAMA_SOCKS5_ROTATION_ENABLED = 'false';
process.env.MKVDRAMA_FLARESOLVERR_ENABLED = 'true';
process.env.MKVDRAMA_SEARCH_ALLOW_FLARESOLVERR = 'true';
process.env.MKVDRAMA_RESULT_CACHE_ENABLED = 'false';
process.env.FLARESOLVERR_URL = 'http://100.104.177.44:8191';
process.env.FLARESOLVERR_PROXY_URL = 'http://100.104.177.44:3128';
process.env.HUBCLOUD_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';

const { getMkvDramaStreams } = await import('./lib/http-streams/providers/mkvdrama/streams.js');

console.log('=== MKVDrama Simple E2E Test ===');

async function test() {
    const tmdbId = 'tt10919420'; // Squid Game
    const type = 'movie';

    console.log(`Testing: ${tmdbId} (${type})\n`);

    const startTime = Date.now();

    try {
        const streams = await getMkvDramaStreams(tmdbId, type, null, null, { clientIp: '127.0.0.1' });
        const elapsed = Date.now() - startTime;

        console.log(`\n=== Results (${elapsed}ms) ===`);
        console.log(`Found ${streams.length} streams`);

        if (streams.length === 0) {
            console.log('❌ FAILED: No streams found');
            return false;
        }

        // Check for video URLs
        let videoCount = 0;
        for (const stream of streams) {
            if (stream.url && (stream.url.includes('http') || stream.url.includes('magnet:'))) {
                videoCount++;
            }
        }

        console.log(`\n✅ SUCCESS: Found ${videoCount} video-resolvable streams`);
        
        streams.slice(0, 3).forEach((s, i) => {
            console.log(`\n  ${i + 1}. ${s.name || 'Unknown'}`);
            if (s.title) console.log(`     ${s.title.split('\n')[0]}`);
            if (s.url) {
                const preview = s.url.length > 70 ? s.url.substring(0, 70) + '...' : s.url;
                console.log(`     ${preview}`);
            }
        });

        return videoCount > 0;
    } catch (error) {
        console.log(`\n=== Error ===`);
        console.log(`❌ FAILED: ${error.message}`);
        console.error(error);
        return false;
    }
}

test().then(success => {
    console.log('\n=== Test Complete ===');
    process.exit(success ? 0 : 1);
}).catch(err => {
    console.error('Fatal:', err);
    process.exit(1);
});
