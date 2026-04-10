/**
 * Test MKVDrama URL Resolution
 */

import { config } from 'dotenv';
config();

process.env.MKVDRAMA_DIRECT_PROXY_URL = 'http://100.104.177.44:3128';
process.env.MKVDRAMA_SOCKS5_ROTATION_ENABLED = 'false';
process.env.FLARESOLVERR_URL = 'http://100.104.177.44:8191';
process.env.FLARESOLVERR_PROXY_URL = 'http://100.104.177.44:3128';
process.env.HUBCLOUD_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';

const { getMkvDramaStreams } = await import('./lib/http-streams/providers/mkvdrama/streams.js');
const { resolveHttpStreamUrl } = await import('./lib/http-streams/resolvers/http-resolver.js');

console.log('=== MKVDrama Resolution Test ===\n');

async function test() {
    const tmdbId = 'tt10919420'; // Squid Game
    
    console.log(`Step 1: Getting streams from MKVDrama...`);
    const streams = await getMkvDramaStreams(tmdbId, 'movie', null, null, { clientIp: '127.0.0.1' });
    
    console.log(`Found ${streams.length} streams\n`);
    
    if (streams.length === 0) {
        console.log('❌ No streams found');
        return false;
    }
    
    // Test resolution on first stream
    const testStream = streams[0];
    console.log(`Testing stream: ${testStream.name}`);
    console.log(`URL: ${testStream.url.substring(0, 100)}...\n`);
    
    console.log(`Step 2: Resolving URL...`);
    const resolveStart = Date.now();
    const resolvedUrl = await resolveHttpStreamUrl(testStream.url);
    const resolveTime = Date.now() - resolveStart;
    
    console.log(`\n=== Resolution Result (${resolveTime}ms) ===`);
    
    if (resolvedUrl) {
        console.log('✅ SUCCESS: URL resolved!');
        console.log(`Resolved URL: ${resolvedUrl.substring(0, 150)}...`);
        
        // Check if it's a valid video URL
        if (resolvedUrl.includes('pixeldrain') || resolvedUrl.includes('workers.dev') || resolvedUrl.includes('.mp4')) {
            console.log('✅ Valid video host detected');
        }
        return true;
    } else {
        console.log('❌ FAILED: URL resolution returned null');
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
