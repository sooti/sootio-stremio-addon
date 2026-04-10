/**
 * Test MKVDrama full stream resolution (subprocess to isolate puppeteer)
 */

import { config } from 'dotenv';
config();

// Set configuration with working HTTP proxy
process.env.MKVDRAMA_DIRECT_PROXY_URL = 'http://100.104.177.44:3128';
process.env.MKVDRAMA_SOCKS5_ROTATION_ENABLED = 'false';
process.env.MKVDRAMA_FLARESOLVERR_ENABLED = 'true';
process.env.MKVDRAMA_SEARCH_ALLOW_FLARESOLVERR = 'true';
process.env.MKVDRAMA_RESULT_CACHE_ENABLED = 'false';
process.env.MKVDRAMA_DISCOVERY_BROWSER_FALLBACK_ENABLED = 'false';
process.env.MKVDRAMA_SLUG_FALLBACK_ENABLED = 'true';
process.env.MKVDRAMA_DIRECT_WORKER_ENABLED = 'false';
process.env.MKVDRAMA_DISCOVERY_ALLOW_BYPARR = 'false';
process.env.MKVDRAMA_FLARESOLVERR_ENABLED = 'true';
process.env.FLARESOLVERR_URL = 'http://100.104.177.44:8191';
process.env.FLARESOLVERR_PROXY_URL = 'http://100.104.177.44:3128';
process.env.HUBCLOUD_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';

const { getMkvDramaStreams } = await import('./lib/http-streams/providers/mkvdrama/streams.js');

console.log('=== MKVDrama Full Stream Test ===');
console.log(`Proxy: ${process.env.MKVDRAMA_DIRECT_PROXY_URL}`);
console.log(`FlareSolverr: ${process.env.FLARESOLVERR_URL}`);
console.log('');

async function test() {
    const tmdbId = 'tt10919420'; // Squid Game
    const type = 'movie';
    
    console.log(`Testing: ${tmdbId} (${type})`);
    console.log('');
    
    const startTime = Date.now();
    
    try {
        const streams = await getMkvDramaStreams(tmdbId, type, null, null, {
            clientIp: '127.0.0.1'
        });
        
        const elapsed = Date.now() - startTime;
        
        console.log('');
        console.log(`=== Results (${elapsed}ms) ===`);
        console.log(`Found ${streams.length} streams`);
        
        if (streams.length === 0) {
            console.log('❌ FAILED: No streams found');
            return false;
        }
        
        // Check for error streams
        const errorStreams = streams.filter(s => s.name && (s.name.includes('Limited') || s.name.includes('Blocked') || s.name.includes('Busy')));
        if (errorStreams.length > 0) {
            console.log('❌ FAILED: Got error streams:');
            errorStreams.forEach(s => console.log(`  - ${s.title}`));
            return false;
        }
        
        // Display working streams
        console.log('');
        console.log('✅ SUCCESS: Found working streams:');
        streams.slice(0, 5).forEach((stream, i) => {
            console.log(`  ${i + 1}. ${stream.name}`);
            if (stream.title) {
                const titleLines = stream.title.split('\n');
                console.log(`     ${titleLines[0]}`);
            }
            if (stream.url) {
                const urlPreview = stream.url.length > 60 ? stream.url.substring(0, 60) + '...' : stream.url;
                console.log(`     ${urlPreview}`);
            }
        });
        
        if (streams.length > 5) {
            console.log(`  ... and ${streams.length - 5} more`);
        }
        
        return true;
    } catch (error) {
        const elapsed = Date.now() - startTime;
        console.log('');
        console.log(`=== Error (${elapsed}ms) ===`);
        console.log(`❌ FAILED: ${error.message}`);
        if (error.stack) console.log('Stack:', error.stack);
        return false;
    }
}

test().then(success => {
    console.log('');
    console.log('=== Test Complete ===');
    process.exit(success ? 0 : 1);
}).catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
});
