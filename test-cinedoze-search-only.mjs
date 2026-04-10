import { makeRequest } from './lib/http-streams/utils/http.js';

async function testSearch() {
  const url = 'https://cinedoze.tv/search/breaking%20bad/';
  console.log(`Fetching: ${url}`);
  
  try {
    const response = await makeRequest(url, { parseHTML: true, timeout: 5000 });
    const $ = response.document;
    
    console.log(`Status: ${response.statusCode}`);
    console.log(`Got document: ${$ ? 'yes' : 'no'}`);
    
    if (!$) {
      console.log('Body snippet:', response.body?.substring(0, 200));
      return;
    }
    
    const articles = $('article').length;
    console.log(`Found ${articles} articles`);
    
    if (articles > 0) {
      console.log('✅ Search works!');
    } else {
      console.log('❌ No articles found in search results');
      console.log('HTML snippet:', $('body').html()?.substring(0, 300));
    }
  } catch (err) {
    console.error('Error:', err.message);
  }
  
  process.exit(0);
}

testSearch();
