#!/usr/bin/env node

import 'dotenv/config';
import { makeRequest } from '../lib/http-streams/utils/http.js';
import * as cheerio from 'cheerio';

async function debugMalluMv() {
    console.log('\n=== DEBUG MALLUMV ===');
    const BASE_URL = 'https://mallumv.life';
    const query = 'Inception';
    const url = `${BASE_URL}/search.php?q=${encodeURIComponent(query)}`;

    console.log('URL:', url);
    try {
        const response = await makeRequest(url, { parseHTML: true, timeout: 8000 });
        const $ = response.document;

        console.log('Response status:', response.status);
        console.log('Response body length:', response.body?.length || 0);

        const rows = $('table tbody tr, tr');
        console.log('Found rows:', rows.length);

        const results = [];
        rows.each((_, el) => {
            const $el = $(el);
            const title = $el.find('td:first-child').text() || $el.find('a').text();
            const link = $el.find('a').attr('href');
            if (title && link) {
                results.push({ title: title.trim(), url: link });
            }
        });

        console.log('Parsed results:', results.length);
        results.slice(0, 3).forEach(r => {
            console.log('  -', r.title.substring(0, 80));
        });
    } catch(e) {
        console.log('ERROR:', e.message);
    }
}

async function debugCineDoze() {
    console.log('\n=== DEBUG CINEDOZE ===');
    const BASE_URL = 'https://cinedoze.tv';
    const query = 'Inception';
    const url = `${BASE_URL}/search/Inception/`;

    console.log('URL:', url);
    try {
        const response = await makeRequest(url, { parseHTML: true, timeout: 8000 });
        const $ = response.document;

        console.log('Response status:', response.status);
        console.log('Response body length:', response.body?.length || 0);

        // Check for different selectors
        const posts1 = $('.post-item, article, .entry');
        const posts2 = $('a[href*="/download/"], a[href*="/movie/"]');
        console.log('Potential post elements:', posts1.length, 'OR', posts2.length);

        if (posts1.length > 0) {
            console.log('Found posts with post-item selector');
            posts1.slice(0, 3).each((_, el) => {
                const title = $(el).text().substring(0, 80);
                console.log('  -', title);
            });
        }
    } catch(e) {
        console.log('ERROR:', e.message);
    }
}

async function debugMKVCinemas() {
    console.log('\n=== DEBUG MKVCINEMAS ===');
    const BASE_URL = 'https://mkvcinemas.ph';
    const query = 'Inception';
    const url = `${BASE_URL}/?s=${encodeURIComponent(query)}`;

    console.log('URL:', url);
    try {
        const response = await makeRequest(url, { parseHTML: true, timeout: 8000 });
        const $ = response.document;

        console.log('Response status:', response.status);
        console.log('Response body length:', response.body?.length || 0);

        const posts = $('article, .post, .entry, .item');
        console.log('Found post elements:', posts.length);

        if (posts.length > 0) {
            posts.slice(0, 3).each((_, el) => {
                const title = $(el).find('h2, h3, a').first().text();
                console.log('  -', title.substring(0, 80));
            });
        }
    } catch(e) {
        console.log('ERROR:', e.message);
    }
}

async function debugMoviesLeech() {
    console.log('\n=== DEBUG MOVIESLEECH ===');
    const BASE_URL = 'https://moviesleech.link';
    const query = 'Inception';
    const url = `${BASE_URL}/?s=${encodeURIComponent(query)}`;

    console.log('URL:', url);
    try {
        const response = await makeRequest(url, { parseHTML: true, timeout: 8000 });
        const $ = response.document;

        console.log('Response status:', response.status);
        console.log('Response body length:', response.body?.length || 0);

        const posts = $('article, .post, .entry, .item');
        console.log('Found post elements:', posts.length);

        if (posts.length > 0) {
            posts.slice(0, 3).each((_, el) => {
                const title = $(el).find('h2, h3, a').first().text();
                console.log('  -', title.substring(0, 80));
            });
        } else {
            // Check page content
            const text = $.text().substring(0, 500);
            console.log('Page text (first 500 chars):', text);
        }
    } catch(e) {
        console.log('ERROR:', e.message);
    }
}

async function main() {
    await debugMalluMv();
    await debugCineDoze();
    await debugMKVCinemas();
    await debugMoviesLeech();
}

main().catch(console.error);
