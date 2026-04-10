import 'dotenv/config';
import { getMoviesLeechStreams } from './lib/http-streams/providers/moviesleech/streams.js';

const TEST_MOVIE = {
    tmdbId: '44667',
    name: 'The Housemaid',
    year: 2010,
    type: 'movie'
};

const CONFIG = { clientIp: '127.0.0.1' };

async function test() {
    console.log('Testing MoviesLeech...');
    try {
        const streams = await getMoviesLeechStreams(
            TEST_MOVIE.tmdbId,
            TEST_MOVIE.type,
            null,
            null,
            CONFIG,
            { name: TEST_MOVIE.name, year: TEST_MOVIE.year }
        );
        console.log(`Got ${streams.length} streams`);
        if (streams.length > 0) {
            console.log('Sample stream:', JSON.stringify(streams[0], null, 2));
        }
    } catch (err) {
        console.error('Error:', err.message);
        console.error(err.stack);
    }
}

test();
