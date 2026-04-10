import axios from 'axios';

const BASE_URL = 'http://localhost:3000';

async function testCineDoze() {
  try {
    // Use an IMDB ID that's more likely to work
    const imdbId = 'tt0068646'; // The Godfather - classic movie
    const cacheKey = `${imdbId}:movie`;
    
    console.log(`\nTesting CineDoze via addon API for ${imdbId}...\n`);
    
    const response = await axios.get(`${BASE_URL}/stream/movie/${imdbId}.json`, {
      timeout: 60000,
      validateStatus: () => true
    });
    
    if (response.status !== 200) {
      console.log(`❌ API returned status ${response.status}`);
      return;
    }
    
    const streams = response.data.streams || [];
    console.log(`Total streams: ${streams.length}`);
    
    // Filter for CineDoze streams
    const cinedozeStreams = streams.filter(s => s.name?.includes('CineDoze'));
    console.log(`CineDoze streams: ${cinedozeStreams.length}`);
    
    if (cinedozeStreams.length > 0) {
      console.log('\n✅ CineDoze returned streams:');
      cinedozeStreams.slice(0, 3).forEach((s, i) => {
        console.log(`  [${i}] ${s.name}`);
      });
    } else {
      console.log('\n❌ No CineDoze streams found');
    }
    
  } catch (err) {
    console.error('Test failed:', err.message);
  }
}

// Start the test after a short delay to allow server to start
setTimeout(testCineDoze, 2000);
