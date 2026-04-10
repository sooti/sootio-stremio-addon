/**
 * Debug test for "Judge" drama search
 */

import { scrapeMkvDramaSearch } from './lib/http-streams/providers/mkvdrama/search.js';
import { getSortedMatches } from './lib/http-streams/utils/parsing.js';

async function testJudgeSearch() {
    console.log('=== Testing Judge Drama Search ===\n');

    const testQueries = [
        'The Judge Returns',
        'Judge Returns',
        'Judge',
        'The Judge'
    ];

    for (const query of testQueries) {
        console.log(`\n--- Searching for: "${query}" ---`);
        try {
            const results = await scrapeMkvDramaSearch(query);
            console.log(`Found ${results.length} results:`);
            
            if (results.length > 0) {
                results.slice(0, 5).forEach((r, i) => {
                    console.log(`  ${i + 1}. ${r.title} (score: N/A)`);
                });

                const sorted = getSortedMatches(results, query);
                console.log(`\nSorted matches (minScore 35):`);
                if (sorted.length > 0) {
                    sorted.slice(0, 3).forEach((r, i) => {
                        console.log(`  ${i + 1}. ${r.title} (score: ${r.score})`);
                    });
                } else {
                    console.log(`  No matches above threshold`);
                }
            } else {
                console.log('  No results found');
            }
        } catch (err) {
            console.error(`  Error: ${err.message}`);
        }

        await new Promise(r => setTimeout(r, 2000)); // Rate limit
    }

    console.log('\n=== Test Complete ===');
}

testJudgeSearch().catch(console.error);
