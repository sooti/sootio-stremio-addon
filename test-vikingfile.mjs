import 'dotenv/config';
import { validateSeekableUrl } from './lib/http-streams/utils/validation.js';

async function test() {
    const vikingUrl = 'https://vikingfile.com/f/LxVy2dBZHd';
    
    console.log(`Testing VikingFile URL for 206 support...\n`);
    console.log(`URL: ${vikingUrl}\n`);
    
    try {
        const validation = await validateSeekableUrl(vikingUrl, {
            requirePartialContent: true,
            timeout: 10000
        });
        
        console.log(`Status: ${validation.statusCode}`);
        console.log(`Valid 206: ${validation.isValid}`);
        console.log(`Supports ranges: ${validation.acceptRanges}`);
        
        if (validation.isValid) {
            console.log('\n✓ VikingFile URL is 206-capable!');
        } else {
            console.log('\n✗ VikingFile URL does NOT support 206');
            console.log(`Validation details: ${JSON.stringify(validation, null, 2)}`);
        }
    } catch (err) {
        console.error(`✗ Validation failed: ${err.message}`);
    }
}

test();
