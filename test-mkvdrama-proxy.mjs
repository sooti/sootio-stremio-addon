/**
 * Test MKVDrama with SOCKS5 proxy 100.109.163.45:1080
 */

import { config } from 'dotenv';
config();

// Set proxy configuration
process.env.MKVDRAMA_DIRECT_PROXY_URL = 'socks5h://100.109.163.45:1080';
process.env.MKVDRAMA_SOCKS5_ROTATION_ENABLED = 'false';
process.env.MKVDRAMA_FLARESOLVERR_ENABLED = 'true';
process.env.MKVDRAMA_SEARCH_ALLOW_FLARESOLVERR = 'true';
process.env.MKVDRAMA_RESULT_CACHE_ENABLED = 'false';
process.env.FLARESOLVERR_URL = 'http://100.104.177.44:8191';
process.env.FLARESOLVERR_PROXY_URL = 'socks5h://100.109.163.45:1080';

const { getMkvDramaStreams } = await import('./lib/http-streams/providers/mkvdrama/streams.js');

console.log('=== MKVDrama E2E Test with SOCKS5 Proxy ===');
console.log(`Proxy: ${process.env.MKVDRAMA_DIRECT_PROXY_URL}`);
console.log(`FlareSolverr: ${process.env.FLARESOLVERR_URL || 'not configured'}`);
console.log('');

async function test() {
    // Test with a popular K-drama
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
        const errorStreams = streams.filter(s => s.name && s.name.includes('Limited') || s.name.includes('Blocked') || s.name.includes('Busy'));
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
                console.log(`     ${stream.title.split('\n')[0]}`);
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
        console.log('');
        console.log('Stack:', error.stack);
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
