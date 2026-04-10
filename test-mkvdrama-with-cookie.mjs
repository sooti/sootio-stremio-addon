/**
 * Test MKVDrama with provided cf_clearance cookie and Firefox UA
 */

import { config } from 'dotenv';
config();

// Set configuration with provided cookie
process.env.MKVDRAMA_DIRECT_PROXY_URL = 'socks5://100.109.163.45:1080';
process.env.MKVDRAMA_SOCKS5_ROTATION_ENABLED = 'false';
process.env.MKVDRAMA_FLARESOLVERR_ENABLED = 'true';
process.env.MKVDRAMA_SEARCH_ALLOW_FLARESOLVERR = 'false'; // Use cookie directly
process.env.MKVDRAMA_RESULT_CACHE_ENABLED = 'false';
process.env.MKVDRAMA_COOKIE = 'cf_clearance=oY8sjTkQsfYiSt3BxmlLXkFLXXbbitHh.UDBqLSsEeM-1773773348-1.2.1.1-Wv9YbSMVHisWtxPH9MSpnkOnyPaoWeEiz4uf6vAF8vZaPVtOaJ4tDoq8k67Wk1l89DdQAGyE.jxrEwASgCXTD4L2J9Ivy7FWVH.SaQkRqH.WyLAxab3orX23MhooLnizadJ_9vZcmWsVRHqWlX6Wz.JKWrT7s2lLvw019zbMyEQkjV.S3uOzjivr77koB7mhuoRSZOA6EI8KNgWSHchxA..LE0dM1e61VSmnu8N8T7w8JtOOlUf0B.t3Df_kXCm4edpvSS5x.DuSIB6__uBtdFcgUJNq3zqHEvvRFLJRafxeaYLSji07XYw.3dfA9dfWaSRZmsH1HwvsKmyIy1xFtg';
process.env.HUBCLOUD_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';

const { scrapeMkvDramaSearch, loadMkvDramaContent } = await import('./lib/http-streams/providers/mkvdrama/search.js');

console.log('=== MKVDrama Test with Cookie ===');
console.log(`Proxy: ${process.env.MKVDRAMA_DIRECT_PROXY_URL}`);
console.log(`User Agent: ${process.env.HUBCLOUD_USER_AGENT}`);
console.log(`Cookie set: ${!!process.env.MKVDRAMA_COOKIE}`);
console.log('');

async function test() {
    const query = 'Squid Game';
    
    console.log('=== TEST: Search ===');
    console.log(`Searching for: "${query}"`);
    
    const searchStart = Date.now();
    
    try {
        const searchResults = await scrapeMkvDramaSearch(query);
        const searchElapsed = Date.now() - searchStart;
        
        console.log(`Search completed in ${searchElapsed}ms`);
        console.log(`Found ${searchResults.length} results`);
        
        if (searchResults.length === 0) {
            console.log('❌ FAILED: No search results');
            return false;
        }
        
        searchResults.slice(0, 3).forEach((r, i) => {
            console.log(`  ${i + 1}. ${r.title}`);
            console.log(`     ${r.url}`);
        });
        
        // Test content load
        if (searchResults.length > 0) {
            console.log('');
            console.log('=== TEST: Load Content ===');
            const firstResult = searchResults[0];
            console.log(`Loading: ${firstResult.url}`);
            
            const contentStart = Date.now();
            const content = await loadMkvDramaContent(firstResult.url);
            const contentElapsed = Date.now() - contentStart;
            
            console.log(`Content loaded in ${contentElapsed}ms`);
            console.log(`Title: ${content.title || 'N/A'}`);
            console.log(`Download links: ${content.downloadLinks?.length || 0}`);
            
            if (!content.downloadLinks || content.downloadLinks.length === 0) {
                console.log('❌ No download links found');
                if (content.blockedReason) {
                    console.log(`Blocked: ${content.blockedReason}`);
                }
            } else {
                console.log('');
                console.log('✅ SUCCESS: Found download links:');
                content.downloadLinks.slice(0, 5).forEach((link, i) => {
                    console.log(`  ${i + 1}. ${link.url}`);
                    if (link.label) console.log(`     Label: ${link.label}`);
                });
            }
        }
        
        return true;
    } catch (error) {
        console.log(`❌ Error: ${error.message}`);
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
