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
    console.log('Testing MoviesLeech with FlareSolverr...');
    const start = Date.now();
    try {
        const streams = await getMoviesLeechStreams(
            TEST_MOVIE.tmdbId,
            TEST_MOVIE.type,
            null,
            null,
            CONFIG,
            { name: TEST_MOVIE.name, year: TEST_MOVIE.year }
        );
        const elapsed = Date.now() - start;
        console.log(`Completed in ${elapsed}ms`);
        console.log(`Got ${streams.length} streams`);
        if (streams.length > 0) {
            console.log('First stream:', {
                name: streams[0].name,
                title: streams[0].title?.split('\n')[0],
                url: streams[0].url?.substring(0, 80)
            });
        }
    } catch (err) {
        const elapsed = Date.now() - start;
        console.log(`Error after ${elapsed}ms:`, err.message);
    }
}

test();
