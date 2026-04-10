import 'dotenv/config';
import { fetchWithFlaresolverr } from './lib/util/flaresolverr-manager.js';

async function testSaveLinks() {
    const url = 'https://savelinks.me/view/AF74nxsRzD';
    
    console.log(`Fetching: ${url}\n`);
    const result = await fetchWithFlaresolverr(url, { timeout: 30000 });
    
    if (!result || !result.body) {
        console.log('ERROR: No response body');
        return;
    }
    
    const body = result.body;
    console.log(`Total body size: ${body.length} bytes\n`);
    
    // Look for data in various formats
    console.log('=== Searching for content patterns ===\n');
    
    // JSON data
    if (body.includes('window.') || body.includes('__DATA__')) {
        console.log('[JSON data found in window objects]');
        const jsonMatch = body.match(/window\.\w+\s*=\s*({[^}]*})/);
        if (jsonMatch) console.log(jsonMatch[1].substring(0, 200));
    }
    
    // Livewire data
    if (body.includes('livewire')) {
        console.log('\n[Livewire detected]');
        const lwMatch = body.match(/@json\((.*?)\)/s);
        if (lwMatch) console.log(lwMatch[1].substring(0, 300));
    }
    
    // Any href attributes
    const hrefs = body.match(/href="([^"]*hub[^"]*)"/gi);
    if (hrefs) {
        console.log('\n[Hub links found]');
        hrefs.forEach(h => console.log('  ' + h));
    }
    
    // Look for common download domains
    const domains = ['hubcloud', 'hubdrive', 'pixeldrain', 'gdrive', 'mediafire', 'dropbox'];
    domains.forEach(d => {
        const pattern = new RegExp(`https?://[^\\s"'<>]*${d}[^\\s"'<>]*`, 'gi');
        const matches = body.match(pattern);
        if (matches) {
            console.log(`\n[${d.toUpperCase()} links]`);
            matches.forEach(m => console.log('  ' + m));
        }
    });
    
    // Print the BODY content area (not head)
    const bodyMatch = body.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
        console.log('\n[BODY content - first 3000 chars]');
        const bodyContent = bodyMatch[1];
        console.log(bodyContent.substring(0, 3000));
    }
}

testSaveLinks().catch(console.error);
