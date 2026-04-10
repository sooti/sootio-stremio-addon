import { getCineDozeStreams } from './lib/http-streams.js';

const IMDB_ID = 'tt10016180'; // The Housemaid (2024 Korean film)
const TYPE = 'movie';

async function test() {
  console.log(`\n=== Testing CineDoze with Cloudflare bypass (${IMDB_ID}) ===\n`);
  
  try {
    console.log('Retrieving streams...');
    const streams = await getCineDozeStreams(IMDB_ID, TYPE, null, null, {});
    
    console.log(`Got ${streams?.length || 0} streams\n`);
    
    if (!streams || streams.length === 0) {
      console.log('❌ No streams returned');
      return;
    }
    
    // List stream info
    streams.slice(0, 5).forEach((stream, i) => {
      console.log(`[${i}] ${stream.name}`);
      console.log(`    URL: ${stream.url?.substring(0, 70)}...` || 'N/A');
    });
    
  } catch (err) {
    console.error('Test failed:', err.message);
  }
}

test().catch(console.error);
