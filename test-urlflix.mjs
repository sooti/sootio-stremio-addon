import 'dotenv/config';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { fetchWithFlaresolverr } from './lib/util/flaresolverr-manager.js';

async function testUrlflix() {
    // These are from the MoviesMod test
    const urlflixUrls = [
        'https://urlflix.xyz/gets/dSix1PojTO',
        'https://urlflix.xyz/gets/AAJtdNLsET',
        'https://urlflix.xyz/gets/kFzZ2NX2ii'
    ];
    
    for (const url of urlflixUrls) {
        console.log(`\n${'='.repeat(80)}`);
        console.log(`Testing: ${url}`);
        console.log('='.repeat(80));
        
        try {
            // Try direct request
            console.log('\n[Attempt 1: Direct request]');
            const res = await axios.get(url, {
                timeout: 5000,
                headers: {
                    'User-Agent': 'Mozilla/5.0',
                    'Accept': 'text/html,application/xhtml+xml'
                },
                maxRedirects: 5
            });
            
            const $ = cheerio.load(res.data);
            console.log(`Status: ${res.status}`);
            console.log(`Redirected to: ${res.request.url === url ? 'No' : res.request.url}`);
            
            // Look for content
            const allLinks = $('a[href]');
            console.log(`Links found: ${allLinks.length}`);
            allLinks.slice(0, 10).each((i, el) => {
                const href = $(el).attr('href');
                const text = $(el).text().substring(0, 50);
                console.log(`  ${i+1}. ${text} => ${href.substring(0, 80)}`);
            });
            
            // Look for buttons or clickable elements
            const buttons = $('button, [role="button"]');
            console.log(`\nButtons: ${buttons.length}`);
            buttons.slice(0, 5).each((i, el) => {
                console.log(`  ${$(el).text().substring(0, 80)}`);
            });
            
            // Look for video players
            if (res.data.includes('video') || res.data.includes('player')) {
                console.log('\n[Video player detected]');
            }
            
            // Look for m3u8 or stream URLs
            if (res.data.includes('.m3u8') || res.data.includes('stream')) {
                console.log('[Stream URL detected]');
                const m3u8Match = res.data.match(/https?:[^"\s]*\.m3u8[^\s"]*/);
                if (m3u8Match) console.log('  ' + m3u8Match[0]);
            }
            
        } catch (e) {
            console.log(`Direct request failed: ${e.response?.status || e.message}`);
            
            // Try with FlareSolverr
            if (e.response?.status === 403 || e.code === 'ERR_INVALID_URL') {
                console.log('\n[Attempt 2: Using FlareSolverr]');
                try {
                    const result = await fetchWithFlaresolverr(url, { timeout: 30000 });
                    if (result && result.body) {
                        const $ = cheerio.load(result.body);
                        const allLinks = $('a[href]');
                        console.log(`Links found: ${allLinks.length}`);
                        allLinks.slice(0, 10).each((i, el) => {
                            const href = $(el).attr('href');
                            const text = $(el).text().substring(0, 50);
                            console.log(`  ${i+1}. ${text} => ${href?.substring(0, 80)}`);
                        });
                    }
                } catch (flareErr) {
                    console.log(`FlareSolverr failed: ${flareErr.message}`);
                }
            }
        }
        
        // Wait a bit between requests
        await new Promise(r => setTimeout(r, 1000));
    }
}

testUrlflix().catch(console.error);
