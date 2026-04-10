import axios from 'axios';

async function testFlaresolverr() {
  const url = 'https://cinedoze.tv/search/breaking%20bad/';
  
  console.log(`Testing FlareSolverr against: ${url}`);
  
  try {
    const response = await axios.post('http://100.104.177.44:8191/v1', {
      cmd: 'request.get',
      url,
      maxTimeout: 45000,
      proxy: { url: 'socks5h://100.104.177.44:1080' }
    }, {
      timeout: 50000,
      headers: { 'Content-Type': 'application/json' }
    });
    
    const solution = response?.data?.solution;
    if (solution) {
      console.log(`✅ FlareSolverr success!`);
      console.log(`   URL: ${solution.url}`);
      console.log(`   Response length: ${solution.response?.length || 0}`);
      if (solution.response) {
        console.log(`   Body snippet: ${solution.response.substring(0, 150)}`);
      }
    } else {
      console.log(`❌ No solution in response:`, response.data);
    }
  } catch (err) {
    console.error(`❌ FlareSolverr failed: ${err.message}`);
  }
  
  process.exit(0);
}

testFlaresolverr();
