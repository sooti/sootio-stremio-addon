import fetch from 'node-fetch';
import { load } from 'cheerio';

async function searchCineDoze(query) {
  try {
    const url = `https://cinedoze.tv/?s=${encodeURIComponent(query)}`;
    console.log(`Searching: ${url}`);
    
    const response = await fetch(url, { timeout: 10000 });
    const html = await response.text();
    const $ = load(html);
    
    const results = [];
    $('.movie-item, .series-item, .post').each((i, elem) => {
      const link = $(elem).find('a').first().attr('href');
      const title = $(elem).find('h3, .title').text().trim() || $(elem).find('a').attr('title');
      
      if (link && title) {
        results.push({ title, link });
      }
    });
    
    console.log(`Found ${results.length} results:`);
    results.slice(0, 5).forEach(r => {
      console.log(`  - ${r.title}: ${r.link.substring(0, 80)}`);
    });
    
    return results;
  } catch (err) {
    console.error(`Search failed: ${err.message}`);
    return [];
  }
}

searchCineDoze('The Housemaid').catch(console.error);
