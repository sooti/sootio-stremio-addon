import 'dotenv/config';
import { getCineDozeStreams } from './lib/http-streams/providers/cinedoze/streams.js';
import { resolveHttpStreamUrl } from './lib/http-streams/resolvers/http-resolver.js';
import { validateSeekableUrl } from './lib/http-streams/utils/validation.js';

async function test() {
    console.log('Step 1: Search CineDoze for Crime 101...\n');
    
    const streams = await getCineDozeStreams(
        '119882',
        'tv',
        1,
        1,
        { clientIp: '127.0.0.1' },
        { name: 'Crime 101', year: 2023 }
    );
    
    console.log(`Found ${streams.length} streams\n`);
    
    if (streams.length === 0) {
        console.log('✗ No streams found');
        return;
    }
    
    const firstUrl = streams[0].url;
    console.log(`Step 2: Resolve first stream URL...\nURL: ${firstUrl}\n`);
    
    try {
        const resolved = await resolveHttpStreamUrl(firstUrl);
        
        if (!resolved) {
            console.log('✗ Resolution failed (returned null)\n');
            console.log('[This is the CineDoze SaveLinks empty content issue]');
            return;
        }
        
        console.log(`✓ Resolved to: ${resolved.substring(0, 100)}\n`);
        console.log(`Step 3: Check 206 support...\n`);
        
        const validation = await validateSeekableUrl(resolved, {
            requirePartialContent: true,
            timeout: 10000
        });
        
        console.log(`Status: ${validation.statusCode}`);
        console.log(`206 Capable: ${validation.isValid}`);
        
        if (validation.isValid) {
            console.log('\n✓✓ SUCCESS! CineDoze Crime 101 works!');
        } else {
            console.log('\n✗ Resolved URL not 206 capable');
        }
    } catch (err) {
        console.error(`Error during resolution: ${err.message}`);
    }
}

test().catch(console.error);
