import 'dotenv/config';
import { validateSeekableUrl } from './lib/http-streams/utils/validation.js';

async function test() {
    const url = 'https://hubcloud.downloadservers.workers.dev/32cc44e4eb4f5210b7b0dc68647feac8e69ab79975e7f22d2f99bd2506af28a78239e09657a';
    
    console.log(`Testing 206 support on resolved HubCloud URL...\n`);
    
    try {
        const validation = await validateSeekableUrl(url, {
            requirePartialContent: true,
            timeout: 10000
        });
        
        console.log(`Status Code: ${validation.statusCode}`);
        console.log(`206 Capable: ${validation.isValid}`);
        console.log(`Accept Ranges: ${validation.acceptRanges}`);
        console.log(`Content Length: ${validation.contentLength}`);
        
        if (validation.isValid) {
            console.log('\n✓✓ CineDoze WORKS! 206 stream is playable!');
        } else {
            console.log('\n✗ Not 206 capable');
        }
    } catch (err) {
        console.error(`Error: ${err.message}`);
    }
}

test().catch(console.error);
