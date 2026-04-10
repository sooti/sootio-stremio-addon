import { resolveHttpStreamUrl } from './lib/http-streams.js';

// Test with some CineDoze and SaveLinks URLs
const testUrls = [
  // CineDoze direct link example
  'https://cinedoze.tv/links/example-movie-1',
  // SaveLinks example
  'https://savelinks.me/view/example-savelinks'
];

async function test() {
  console.log('\n=== Testing CineDoze URL Resolver ===\n');
  
  for (const url of testUrls) {
    console.log(`Testing: ${url}`);
    
    try {
      const result = await resolveHttpStreamUrl(url);
      
      if (result && result.url) {
        console.log(`  ✅ Resolved to: ${result.url.substring(0, 100)}`);
      } else if (result) {
        console.log(`  ⚠️  Returned result but no URL:`, JSON.stringify(result).substring(0, 150));
      } else {
        console.log(`  ❌ No result returned`);
      }
    } catch (err) {
      console.log(`  ❌ Error: ${err.message}`);
    }
    console.log();
  }
}

test().catch(console.error);
