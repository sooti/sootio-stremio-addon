import { getCineDozeStreams } from './lib/http-streams.js';

console.log('Testing CineDoze for Breaking Bad...');

// Breaking Bad - much more likely to be in Cinemeta
getCineDozeStreams('tt0903747', 'series', 1, 1, {})
  .then(streams => {
    console.log(`Got ${streams?.length || 0} streams`);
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
}, 60000);
