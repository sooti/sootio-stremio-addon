/**
 * Debug MKVDrama flow without Puppeteer
 * Tests catalog search and matching only
 */

import { scrapeMkvDramaSearch, loadMkvDramaContent } from './lib/http-streams/providers/mkvdrama/search.js';
import { getSortedMatches } from './lib/http-streams/utils/parsing.js';

async function testFlow() {
    console.log('=== MKVDrama Debug Flow (No Puppeteer) ===\n');

    // Test 1: Search for "The Judge Returns"
    console.log('--- Test 1: Search ---');
    const query = 'The Judge Returns';
    const results = await scrapeMkvDramaSearch(query);
    
    console.log(`Search results for "${query}": ${results.length}`);
    results.forEach((r, i) => {
        console.log(`  ${i + 1}. ${r.title}`);
        console.log(`     URL: ${r.url}`);
    });

    if (results.length === 0) {
        console.log('No results found - this is the issue!');
        return;
    }

    // Test 2: Get best match
    console.log('\n--- Test 2: Matching ---');
    const sorted = getSortedMatches(results, query);
    console.log(`Sorted matches: ${sorted.length}`);
    sorted.slice(0, 3).forEach((r, i) => {
        console.log(`  ${i + 1}. ${r.title} (score: ${r.score})`);
    });

    if (sorted.length === 0) {
        console.log('No matches above threshold - this could be the issue!');
        return;
    }

    // Test 3: Try to load content (this requires Puppeteer)
    console.log('\n--- Test 3: Content Load (will skip Puppeteer) ---');
    const bestMatch = sorted[0];
    console.log(`Best match: ${bestMatch.title}`);
    console.log(`URL: ${bestMatch.url}`);
    console.log('Skipping content load (requires Puppeteer)');
    
    // Check what the URL structure looks like
    const urlParts = bestMatch.url.split('/');
    console.log(`URL parts: ${urlParts.filter(Boolean).join(' / ')}`);
    const slug = urlParts[urlParts.length - 2] || urlParts[urlParts.length - 1];
    console.log(`Extracted slug: ${slug}`);

    console.log('\n=== Test Complete ===');
    console.log('\nConclusion:');
    console.log('- Search: Working');
    console.log('- Matching: Working');
    console.log('- Content load: Requires Puppeteer (source of segfault)');
    console.log('\nThe issue from test.txt (no logs for "judge") suggests requests');
    console.log('weren\'t reaching MKVDrama, not that MKVDrama was broken.');
}

testFlow().catch(console.error);
