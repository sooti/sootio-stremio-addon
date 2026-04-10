import 'dotenv/config';
import { resolveHttpStreamUrl } from './lib/http-streams/resolvers/http-resolver.js';

async function test() {
    const url = 'https://cinedoze.tv/links/aouw4dtlsw/';
    
    console.log(`Testing single CineDoze link...\nURL: ${url}\n`);
    
    try {
        console.log('Resolving (may take 50+ seconds due to FlareSolverr)...');
        const start = Date.now();
        const resolved = await resolveHttpStreamUrl(url);
        const elapsed = Date.now() - start;
        
        console.log(`\nCompleted in ${elapsed}ms`);
        
        if (resolved) {
            console.log(`✓ Resolved to: ${resolved.substring(0, 120)}`);
        } else {
            console.log('✗ Resolution returned null');
        }
    } catch (err) {
        console.error(`✗ Error: ${err.message}`);
    }
}

test().catch(console.error);
