/**
 * Test full MKVDrama flow for "The Judge Returns"
 */

import { getMkvDramaStreams } from './lib/http-streams/providers/mkvdrama/streams.js';

async function testJudgeStreams() {
    console.log('=== Testing The Judge Returns Streams ===\n');

    // The Judge Returns - tmdbId: tt28106076 (assuming this is the correct ID)
    // Testing with episode 1 of season 1
    const imdbId = 'tt28106076';
    const type = 'series';
    const season = 1;
    const episode = 1;

    console.log(`Testing: ${imdbId} S${season}E${episode}`);
    console.log('This may take a while as it needs to bypass Cloudflare...\n');

    const startTime = Date.now();
    try {
        const streams = await getMkvDramaStreams(imdbId, type, season, episode, {});
        const duration = Date.now() - startTime;

        console.log(`\nCompleted in ${(duration / 1000).toFixed(2)}s`);
        console.log(`Found ${streams.length} streams:\n`);

        if (streams.length > 0) {
            streams.slice(0, 5).forEach((stream, i) => {
                console.log(`${i + 1}. ${stream.name}`);
                console.log(`   Title: ${stream.title}`);
                console.log(`   URL: ${stream.url?.substring(0, 100)}...`);
                console.log('');
            });
            console.log('✓ SUCCESS - Streams returned!');
        } else {
            console.log('✗ No streams returned');
        }
    } catch (error) {
        console.error(`Error: ${error.message}`);
        console.error(error.stack);
    }

    console.log('\n=== Test Complete ===');
}

testJudgeStreams().catch(console.error);
