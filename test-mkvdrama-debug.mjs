/**
 * Test TMDB fallback for tt32919834
 */
import { config } from 'dotenv';
config();

const TMDB_API_KEY = process.env.TMDB_API_KEY;
console.log(`TMDB_API_KEY: ${TMDB_API_KEY ? 'set' : 'NOT SET'}`);

const findUrl = `https://api.themoviedb.org/3/find/tt32919834?api_key=${TMDB_API_KEY}&external_source=imdb_id`;
console.log('Fetching TMDB find...');
const resp = await fetch(findUrl);
const data = await resp.json();
console.log(`Status: ${resp.status}`);
console.log(`TV results: ${data.tv_results?.length || 0}`);
console.log(`Movie results: ${data.movie_results?.length || 0}`);

if (data.tv_results?.length) {
    const show = data.tv_results[0];
    console.log(`\nFound: ${show.name} (${show.first_air_date})`);
    console.log(`Original: ${show.original_name}`);
    console.log(`TMDB ID: ${show.id}`);

    // Fetch details
    const detailsUrl = `https://api.themoviedb.org/3/tv/${show.id}?api_key=${TMDB_API_KEY}&language=en-US`;
    const detailsResp = await fetch(detailsUrl);
    const details = await detailsResp.json();
    console.log(`\nDetails: ${details.name} (${details.first_air_date})`);
    console.log(`Original name: ${details.original_name}`);
    console.log(`Status: ${details.status}`);
}

process.exit(0);
