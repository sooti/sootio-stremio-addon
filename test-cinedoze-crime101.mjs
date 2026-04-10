import axios from 'axios';
import { getCineDozeStreams, resolveHttpStreamUrl } from './lib/http-streams.js';

const IMDB_ID = 'tt7472926'; // Crime 101
const TYPE = 'series';
const SEASON = 1;
const EPISODE = 1;

async function test() {
  console.log(`\n=== Testing CineDoze with Crime 101 (${IMDB_ID}) ===\n`);
  
  try {
    // Get streams - pass IMDB ID directly
    console.log('1. Retrieving streams for S01E01...');
    const streams = await getCineDozeStreams(IMDB_ID, TYPE, SEASON, EPISODE, {});
    
    console.log(`   Got ${streams?.length || 0} streams\n`);
    
    if (!streams || streams.length === 0) {
      console.log('   ❌ No streams returned');
      return;
    }
    
    // Test each stream
    for (let i = 0; i < Math.min(streams.length, 5); i++) {
      const stream = streams[i];
      const url = stream.url;
      
      if (!url) {
        console.log(`   [${i}] ❌ No URL in stream:`, JSON.stringify(stream).substring(0, 100));
        continue;
      }
      
      console.log(`   [${i}] ${stream.name}`);
      console.log(`       URL: ${url.substring(0, 80)}...`);
      
      try {
        // Try to resolve the URL if it needs resolution
        let finalUrl = url;
        if (url.includes('cinedoze.tv/links/') || url.includes('savelinks.me')) {
          console.log(`       → Resolving link...`);
          const resolved = await resolveHttpStreamUrl(url);
          if (resolved && resolved.url) {
            finalUrl = resolved.url;
            console.log(`       → Resolved to: ${finalUrl.substring(0, 80)}...`);
          } else {
            console.log(`       → Resolution returned no URL`);
            continue;
          }
        }
        
        const response = await axios.head(finalUrl, {
          timeout: 10000,
          maxRedirects: 5,
          validateStatus: () => true,
        });
        
        const status = response.status;
        const supportHttp206 = response.headers['accept-ranges'] === 'bytes' || status === 206;
        const statusStr = status === 206 ? '✅ 206' : 
                         supportHttp206 ? '⚠️  200 (bytes)' : 
                         `❌ ${status}`;
        
        console.log(`       Status: ${statusStr}`);
        console.log(`       Content-Length: ${response.headers['content-length']}`);
      } catch (err) {
        console.log(`       ❌ Error: ${err.message}`);
      }
      console.log();
    }
    
  } catch (err) {
    console.error('Test failed:', err.message);
    console.error(err.stack);
  }
}

test();
