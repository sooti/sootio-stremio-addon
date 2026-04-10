import axios from 'axios';
import { load } from 'cheerio';

async function test() {
  const url = 'https://cinedoze.tv/search/breaking%20bad/';
  
  const response = await axios.post('http://100.104.177.44:8191/v1', {
    cmd: 'request.get',
    url,
    maxTimeout: 45000,
    proxy: { url: 'socks5h://100.104.177.44:1080' }
  }, {
    timeout: 50000
  });
  
  const body = response.data.solution.response;
  const $ = load(body);
  
  console.log('Searching for articles...');
  const articles = $('article');
  console.log(`Found ${articles.length} article elements`);
  
  if (articles.length === 0) {
    // Try alternative selectors
    console.log('\nTrying alternative selectors...');
    console.log(`div.movie-item: ${$('div.movie-item').length}`);
    console.log(`div.series-item: ${$('div.series-item').length}`);
    console.log(`a[href*="/movies/"]: ${$('a[href*="/movies/"]').length}`);
    console.log(`a[href*="/tvshows/"]: ${$('a[href*="/tvshows/"]').length}`);
  }
  
  // Check what's in the body
  console.log('\nBody content (first 500 chars):');
  console.log(body.substring(0, 500));
  
  process.exit(0);
}

test().catch(console.error);
