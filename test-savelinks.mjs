import 'dotenv/config';
import { fetchWithFlaresolverr } from './lib/util/flaresolverr-manager.js';

const testUrls = [
    'https://savelinks.me/view/AF74nxsRzD',
    'https://savelinks.me/view/Cpt6DxM4xr',
    'https://savelinks.me/view/mWNWsQpeWY'
];

async function testSaveLinks() {
    console.log('Testing SaveLinks rendering via FlareSolverr...\n');
    
    for (const url of testUrls) {
        console.log(`\n${'='.repeat(80)}`);
        console.log(`URL: ${url}`);
        console.log('='.repeat(80));
        
        try {
            const result = await fetchWithFlaresolverr(url, { timeout: 30000 });
            
            if (!result || !result.body) {
                console.log('ERROR: No response body');
                continue;
            }
            
            console.log(`Body length: ${result.body.length} bytes\n`);
            
            // Look for common link patterns
            const patterns = {
                'HubCloud links': /https?:\/\/[^\s"'<>]*hubcloud[^\s"'<>]*/gi,
                'HubDrive links': /https?:\/\/[^\s"'<>]*hubdrive[^\s"'<>]*/gi,
                'HubCDN links': /https?:\/\/[^\s"'<>]*hubcdn[^\s"'<>]*/gi,
                'Pixeldrain links': /https?:\/\/[^\s"'<>]*pixeldrain[^\s"'<>]*/gi,
                'Generic download links': /href="([^"]*download[^"]*)"/gi,
                'All anchor hrefs': /<a[^>]+href="([^"]+)"[^>]*>([^<]*)<\/a>/gi
            };
            
            for (const [name, pattern] of Object.entries(patterns)) {
                const matches = result.body.match(pattern);
                if (matches && matches.length > 0) {
                    console.log(`\n[${name}]`);
                    matches.slice(0, 5).forEach((m, i) => {
                        console.log(`  ${i+1}. ${m.substring(0, 100)}`);
                    });
                    if (matches.length > 5) console.log(`  ... and ${matches.length - 5} more`);
                }
            }
            
            // Print first 2000 chars to see structure
            console.log('\n[First 2000 chars of rendered HTML]');
            console.log(result.body.substring(0, 2000));
            
        } catch (err) {
            console.error(`Error: ${err.message}`);
        }
    }
}

testSaveLinks();
