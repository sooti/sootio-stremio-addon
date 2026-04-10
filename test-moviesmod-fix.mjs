import 'dotenv/config';
import { resolveHttpStreamUrl } from './lib/http-streams/resolvers/http-resolver.js';

async function test() {
    const testUrls = [
        'https://urlflix.xyz/gets/dSix1PojTO',
        'https://urlflix.xyz/gets/AAJtdNLsET'
    ];
    
    for (const url of testUrls) {
        console.log(`\nTesting: ${url}`);
        try {
            const resolved = await resolveHttpStreamUrl(url);
            if (resolved) {
                console.log(`✓ Resolved to: ${resolved.substring(0, 120)}`);
                // Check if it's a valid media URL
                if (resolved.includes('206') || resolved.includes('range')) {
                    console.log('✓ 206 range request capable');
                } else {
                    console.log('Note: Not confirmed 206 capable yet');
                }
            } else {
                console.log('✗ Resolution returned null');
            }
        } catch (err) {
            console.error('✗ Error:', err.message);
        }
    }
}

test().catch(console.error);
