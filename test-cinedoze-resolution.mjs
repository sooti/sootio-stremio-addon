import 'dotenv/config';
import { resolveHttpStreamUrl } from './lib/http-streams/resolvers/http-resolver.js';
import { validateSeekableUrl } from './lib/http-streams/utils/validation.js';

async function test() {
    const testUrls = [
        'https://cinedoze.tv/links/aouw4dtlsw/',
        'https://cinedoze.tv/links/1b8u5erchd/',
        'https://cinedoze.tv/links/435bx3va4s/'
    ];
    
    console.log('Testing CineDoze link resolution and 206 support...\n');
    
    for (const url of testUrls) {
        console.log(`\n${'='.repeat(80)}`);
        console.log(`URL: ${url}`);
        console.log('='.repeat(80));
        
        try {
            console.log('Resolving...');
            const resolved = await resolveHttpStreamUrl(url);
            
            if (resolved) {
                console.log(`✓ Resolved to: ${resolved.substring(0, 120)}`);
                
                // Check if 206 capable
                console.log('\nValidating 206 support...');
                const validation = await validateSeekableUrl(resolved, {
                    requirePartialContent: true,
                    timeout: 10000
                });
                
                if (validation.isValid) {
                    console.log(`✓✓ 206 CAPABLE! Status: ${validation.statusCode}`);
                } else {
                    console.log(`✗ NOT 206 capable. Status: ${validation.statusCode}`);
                }
            } else {
                console.log('✗ Resolution returned null');
            }
        } catch (err) {
            console.error(`✗ Error: ${err.message}`);
        }
    }
}

test().catch(console.error);
