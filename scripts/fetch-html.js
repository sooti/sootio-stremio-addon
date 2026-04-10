#!/usr/bin/env node

import 'dotenv/config';
import { makeRequest } from '../lib/http-streams/utils/http.js';

async function fetch(url, name) {
    console.log(`\n=== ${name} ===`);
    console.log('URL:', url);
    try {
        const response = await makeRequest(url, { timeout: 8000 });
        console.log('Status:', response.status);
        console.log('Body (first 2000 chars):');
        console.log(response.body?.substring(0, 2000) || '(no body)');
    } catch(e) {
        console.log('ERROR:', e.message);
    }
}

await fetch('https://mallumv.life/search.php?q=Inception', 'MalluMv');
await fetch('https://cinedoze.tv/search/Inception/', 'CineDoze');
await fetch('https://mkvcinemas.ph/?s=Inception', 'MKVCinemas');
await fetch('https://moviesleech.link/?s=Inception', 'MoviesLeech');
