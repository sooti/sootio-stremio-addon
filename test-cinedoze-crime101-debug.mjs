import 'dotenv/config';
import { getCineDozeStreams } from './lib/http-streams.js';
import { resolveHttpStreamUrl } from './lib/http-streams/resolvers/http-resolver.js';

// Crime 101 IMDB ID
const IMDB_ID = 'tt7472926';
const TYPE = 'series';
const SEASON = 1;
const EPISODE = 1;

async function test() {
  console.log('\n=== CineDoze Crime 101 Debug Test ===\n');
  
  try {
    console.log('1. Getting CineDoze streams...');
    const streams = await getCineDozeStreams(IMDB_ID, TYPE, SEASON, EPISODE, {});
    
    console.log(`   Found ${streams?.length || 0} streams`);
    if (!streams || streams.length === 0) {
      console.log('   ❌ No streams returned from CineDoze');
      return;
    }
    
    console.log('\n2. Testing stream resolution...');
    for (let i = 0; i < Math.min(streams.length, 2); i++) {
      const stream = streams[i];
      console.log(`\n   [${i}] ${stream.name}`);
      console.log(`       URL: ${stream.url?.substring(0, 90)}...`);
      
      try {
        console.log('       Resolving...');
        const resolved = await resolveHttpStreamUrl(stream.url);
        
        if (resolved) {
          console.log(`       ✅ Resolved to: ${resolved.substring(0, 90)}...`);
        } else {
          console.log(`       ❌ Resolution returned null`);
        }
      } catch (err) {
        console.log(`       ❌ Resolution error: ${err.message}`);
      }
    }
    
  } catch (err) {
    console.error('Test failed:', err.message);
    console.error(err.stack);
  }
  
  process.exit(0);
}

test();
