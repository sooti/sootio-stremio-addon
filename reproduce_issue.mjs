import { config } from 'dotenv';
config();

// Replicate environment from test-mkvdrama-e2e.mjs but with local fallbacks if needed
// Or just try to run with default env first?
// Let's try to mimic the successful test environment first, assuming the IP is reachable.
// If not, we can adjust.

process.env.MKVDRAMA_DIRECT_PROXY_URL = 'http://100.104.177.44:3128';
process.env.MKVDRAMA_SOCKS5_ROTATION_ENABLED = 'false';
process.env.MKVDRAMA_FLARESOLVERR_ENABLED = 'true';
process.env.MKVDRAMA_SEARCH_ALLOW_FLARESOLVERR = 'true';
process.env.MKVDRAMA_RESULT_CACHE_ENABLED = 'false';
process.env.MKVDRAMA_DISCOVERY_BROWSER_FALLBACK_ENABLED = 'false';
process.env.FLARESOLVERR_URL = 'http://100.104.177.44:8191';
process.env.FLARESOLVERR_PROXY_URL = 'http://100.104.177.44:3128';
process.env.HUBCLOUD_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';

// Actually, I'll try without specific IPs first, relying on .env or default behavior (puppeteer local).
// If the user's environment has .env set up for docker, it might work.
// But I am running outside docker.
// I'll check if .env exists.

import fs from 'fs';
if (fs.existsSync('.env')) {
    console.log('.env found and loaded');
} else {
    console.log('.env NOT found');
}

const { getMkvDramaStreams } = await import('./lib/http-streams/providers/mkvdrama/streams.js');

console.log('=== MKVDrama Reproduction Script ===');
console.log(`Node version: ${process.version}`);

async function test() {
    // The Judge from Hell (tt32919834)
    const tmdbId = 'tt32919834';
    const type = 'series';
    const season = 1;
    const episode = 8;
    
    console.log(`Testing: ${tmdbId} (${type} S${season}E${episode})`);
    
    try {
        const startTime = Date.now();
        const streams = await getMkvDramaStreams(tmdbId, type, season, episode, {
            clientIp: '127.0.0.1'
        });
        const elapsed = Date.now() - startTime;
        
        console.log(`\nFound ${streams.length} streams in ${elapsed}ms`);
        streams.forEach(s => {
            console.log(`- ${s.name}`);
            console.log(`  Title: ${s.title}`);
            // console.log(`  URL: ${s.url}`);
        });
        
    } catch (error) {
        console.error('Error:', error);
        if (error.cause) console.error('Cause:', error.cause);
    }
}

test();
