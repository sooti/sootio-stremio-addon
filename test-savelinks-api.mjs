import 'dotenv/config';
import axios from 'axios';

async function testSaveLinksAPI() {
    const viewId = 'AF74nxsRzD';
    const baseUrl = 'https://savelinks.me';
    
    console.log('Attempting various SaveLinks API/data retrieval methods...\n');
    
    // Method 1: Try JSON API endpoint
    try {
        console.log('[Method 1] Trying API JSON endpoint...');
        const res = await axios.get(`${baseUrl}/api/view/${viewId}`, {
            timeout: 10000,
            headers: { 'Accept': 'application/json' }
        });
        console.log('SUCCESS:', res.data);
        return;
    } catch (e) {
        console.log('Failed:', e.response?.status || e.message);
    }
    
    // Method 2: Try fetching with AJAX headers
    try {
        console.log('\n[Method 2] Trying with X-Requested-With header...');
        const res = await axios.get(`${baseUrl}/view/${viewId}`, {
            timeout: 10000,
            headers: { 
                'X-Requested-With': 'XMLHttpRequest',
                'Accept': 'application/json'
            }
        });
        console.log('SUCCESS:', res.data);
        return;
    } catch (e) {
        console.log('Failed:', e.response?.status || e.message);
    }
    
    // Method 3: Check the HTML response for data attributes or scripts
    try {
        console.log('\n[Method 3] Fetching HTML and looking for embedded data...');
        const res = await axios.get(`${baseUrl}/view/${viewId}`, {
            timeout: 10000
        });
        
        const body = res.data;
        
        // Look for API calls in the HTML/JS
        const apiCalls = body.match(/fetch\(['"][^'"]*['"][^)]*\)/g);
        if (apiCalls) {
            console.log('Found fetch calls:');
            apiCalls.forEach(c => console.log('  ' + c));
        }
        
        // Look for link data in attributes
        const dataAttrs = body.match(/data-url="([^"]*)"/g);
        if (dataAttrs) {
            console.log('\nFound data-url attributes:');
            dataAttrs.forEach(d => console.log('  ' + d));
        }
        
        // Look for Livewire component data
        const livewireData = body.match(/wire:snapshot="([^"]*)"/);
        if (livewireData) {
            console.log('\nFound wire:snapshot (Livewire state):');
            try {
                const decoded = JSON.parse(livewireData[1].replace(/&quot;/g, '"'));
                console.log(JSON.stringify(decoded, null, 2).substring(0, 500));
            } catch (e) {
                console.log('Could not parse:', e.message);
            }
        }
        
    } catch (e) {
        console.log('Failed:', e.message);
    }
}

testSaveLinksAPI().catch(console.error);
