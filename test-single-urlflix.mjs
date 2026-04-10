import 'dotenv/config';
import { fetchWithFlaresolverr } from './lib/util/flaresolverr-manager.js';

async function test() {
    const url = 'https://urlflix.xyz/gets/dSix1PojTO';
    console.log(`Testing urlflix.xyz with FlareSolverr (timeout 60s)...\n`);
    const start = Date.now();
    
    try {
        const result = await fetchWithFlaresolverr(url, { timeout: 60000 });
        const elapsed = Date.now() - start;
        
        if (result?.body) {
            console.log(`✓ Success in ${elapsed}ms\n`);
            
            // Look for hosting links
            const hosting = result.body.match(/https?:\/\/[^\s"'<>]*(?:vikingfile|pixeldrain|mega)[^\s"'<>]*/i);
            if (hosting) {
                console.log(`✓ Found hosting: ${hosting[0]}`);
            } else {
                console.log('✗ No hosting links found');
                console.log(`\nFirst 1000 chars:\n${result.body.substring(0, 1000)}`);
            }
        } else {
            console.log('✗ No response body');
        }
    } catch (err) {
        console.error(`✗ Error: ${err.message}`);
    }
}

test();
