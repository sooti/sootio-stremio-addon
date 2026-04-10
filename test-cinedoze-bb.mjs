import 'dotenv/config';

// Check if env vars are loaded
console.log('FLARESOLVERR_URL:', process.env.FLARESOLVERR_URL);
console.log('HTTP_FLARESOLVERR_TIMEOUT:', process.env.HTTP_FLARESOLVERR_TIMEOUT);

import { getCineDozeStreams } from './lib/http-streams.js';

console.log('\nTesting CineDoze for Breaking Bad...');

getCineDozeStreams('tt0903747', 'series', 1, 1, {})
  .then(streams => {
    console.log(`\nGot ${streams?.length || 0} streams`);
    if (streams && streams.length > 0) {
      streams.slice(0, 3).forEach((s, i) => {
        console.log(`  [${i}] ${s.name?.substring(0, 80)}`);
        console.log(`       ${s.url?.substring(0, 100)}`);
      });
    }
    process.exit(0);
  })
  .catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
  });

setTimeout(() => {
  console.log('Timeout!');
  process.exit(1);
}, 120000);
