import { getCineDozeStreams } from './lib/http-streams.js';

console.log('Testing CineDoze for Crime 101...');

getCineDozeStreams('tt7472926', 'series', 1, 1, {})
  .then(streams => {
    console.log(`Got ${streams?.length || 0} streams`);
    if (streams && streams.length > 0) {
      console.log(`First stream URL: ${streams[0].url?.substring(0, 100)}`);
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
