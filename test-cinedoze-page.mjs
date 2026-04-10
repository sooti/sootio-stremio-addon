import 'dotenv/config';
import axios from 'axios';
import * as cheerio from 'cheerio';

async function testCinedozePage() {
    // This is the URL from the test results
    const url = 'https://cinedoze.tv/movies/the-housemaid-2010-dual-audio-hindi-korean-bluray-h264-aac-1080p-720p-480p-esub/';
    
    console.log(`Fetching CineDoze detail page...\n`);
    
    try {
        const res = await axios.get(url, {
            timeout: 10000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });
        
        const $ = cheerio.load(res.data);
        
        // Look for download links
        const allLinks = $('a[href*="hubcloud"], a[href*="hubdrive"], a[href*="pixeldrain"], a[href*="savelinks"], a[href*="cinedoze"]');
        console.log(`[Links found: ${allLinks.length}]`);
        allLinks.slice(0, 10).each((i, el) => {
            console.log(`  ${i+1}. ${$(el).attr('href')?.substring(0, 100)}`);
        });
        
        // Look for table with downloads
        const tables = $('table');
        console.log(`\n[Tables found: ${tables.length}]`);
        tables.each((ti, table) => {
            console.log(`\nTable ${ti + 1}:`);
            $(table).find('tr').slice(0, 5).each((i, row) => {
                const cells = $(row).find('td');
                console.log(`  Row ${i}: ${cells.length} cells`);
                if (cells.length > 0) {
                    const cellText = $(cells[0]).text().substring(0, 80);
                    console.log(`    Content: ${cellText}`);
                }
            });
        });
        
        // Look for any links  
        const allA = $('a[href]');
        console.log(`\n[Total <a> tags: ${allA.length}]`);
        
        // Filter for hosting/download related links
        const hostingLinks = [];
        allA.each((i, el) => {
            const href = $(el).attr('href') || '';
            const text = $(el).text() || '';
            if (href.includes('http') && (
                href.includes('hub') || 
                href.includes('pixel') || 
                href.includes('savelinks') || 
                href.includes('cinedoze/links') ||
                href.includes('download') ||
                text.toLowerCase().includes('download')
            )) {
                hostingLinks.push({ href, text: text.substring(0, 50) });
            }
        });
        
        console.log(`\n[Hosting/Download links: ${hostingLinks.length}]`);
        hostingLinks.slice(0, 15).forEach((l, i) => {
            console.log(`  ${i+1}. ${l.text || '(no text)'} => ${l.href.substring(0, 100)}`);
        });
        
    } catch (err) {
        console.error('Error:', err.message);
    }
}

testCinedozePage();
