/**
 * Test MKVDrama search and content via .org browser-based approach
 */

import { config } from 'dotenv';
config();

// Set configuration
process.env.MKVDRAMA_BROWSER_PROXY_URL = process.env.MKVDRAMA_BROWSER_PROXY_URL || 'socks5://100.109.163.45:1080';
process.env.MKVDRAMA_RESULT_CACHE_ENABLED = 'false';
process.env.MKVDRAMA_CACHE_DISABLED = 'true';

const { scrapeMkvDramaSearch, loadMkvDramaContent } = await import('./lib/http-streams/providers/mkvdrama/search.js');

console.log('=== MKVDrama Search & Content Test (.org) ===');
console.log(`Browser proxy: ${process.env.MKVDRAMA_BROWSER_PROXY_URL}`);
console.log('');

async function test() {
    // Test 1: Search
    console.log('=== TEST 1: Search ===');
    const query = 'Silent Truth';
    console.log(`Searching for: "${query}"`);

    const searchStart = Date.now();
    const searchResults = await scrapeMkvDramaSearch(query);
    const searchElapsed = Date.now() - searchStart;

    console.log(`Search completed in ${searchElapsed}ms`);
    console.log(`Found ${searchResults.length} results`);

    if (searchResults.length === 0) {
        console.log('FAILED: No search results');
        return false;
    }

    searchResults.slice(0, 3).forEach((r, i) => {
        console.log(`  ${i + 1}. ${r.title} (${r.year || 'N/A'})`);
        console.log(`     ${r.url}`);
        console.log(`     slug: ${r.slug}`);
    });

    // Test 2: Load content
    console.log('');
    console.log('=== TEST 2: Load Content ===');
    const firstResult = searchResults[0];
    console.log(`Loading: ${firstResult.url}`);

    const contentStart = Date.now();
    const content = await loadMkvDramaContent(firstResult.url);
    const contentElapsed = Date.now() - contentStart;

    console.log(`Content loaded in ${contentElapsed}ms`);
    console.log(`Title: ${content.title || 'N/A'}`);
    console.log(`Download links: ${content.downloadLinks?.length || 0}`);

    if (!content.downloadLinks || content.downloadLinks.length === 0) {
        console.log('FAILED: No download links found');
        return false;
    }

    console.log('');
    console.log('SUCCESS: Found download links:');
    content.downloadLinks.slice(0, 10).forEach((link, i) => {
        console.log(`  ${i + 1}. [${link.quality}] ${link.label}`);
        console.log(`     ${link.url.substring(0, 100)}`);
        if (link.episodeStart != null) console.log(`     Episodes: ${link.episodeStart}-${link.episodeEnd}`);
    });

    if (content.downloadLinks.length > 10) {
        console.log(`  ... and ${content.downloadLinks.length - 10} more`);
    }

    return true;
}

test().then(success => {
    console.log('');
    console.log(`=== Test Complete: ${success ? 'PASS' : 'FAIL'} ===`);
    process.exit(success ? 0 : 1);
}).catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
});
