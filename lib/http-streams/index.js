/**
 * HTTP Streams Main Module
 * Central export point for all HTTP streaming functionality
 */

// Provider exports - 4KHDHub
export { get4KHDHubStreams } from './providers/4khdhub/streams.js';
export { scrape4KHDHubSearch, loadContent } from './providers/4khdhub/search.js';
export {
    extractHubCloudLinks,
    extractHubDriveLinks,
    processHubDriveLink,
    getRedirectLinks,
    extractStreamingLinks,
    processExtractorLinkWithAwait,
    processExtractorLink
} from './providers/4khdhub/extraction.js';

// Provider exports - HDHub4u
export { getRedirectLinksForStream, hdhub4uGetStream } from './providers/hdhub4u/extraction.js';
export { getHDHub4uStreams } from './providers/hdhub4u/streams.js';
export { searchHdHub4uPosts, loadHdHub4uPost } from './providers/hdhub4u/search.js';

// Provider exports - MKVCinemas
export { getMKVCinemasStreams } from './providers/mkvcinemas/streams.js';
export { scrapeMKVCinemasSearch, loadMKVCinemasContent } from './providers/mkvcinemas/search.js';

export { getVixSrcStreams } from './providers/vixsrc/streams.js';
export { getMalluMvStreams } from './providers/mallumv/streams.js';
export { getCineDozeStreams } from './providers/cinedoze/streams.js';
// Provider exports - MoviesMod
export { getMoviesModStreams } from './providers/moviesmod/streams.js';

// Provider exports - MoviesLeech
export { getMoviesLeechStreams } from './providers/moviesleech/streams.js';

// Provider exports - AnimeFlix
export { getAnimeFlixStreams } from './providers/animeflix/streams.js';
export { get111477Streams } from './providers/111477/streams.js';
export { scrape111477Search, load111477Content } from './providers/111477/search.js';
export { getXDMoviesStreams } from './providers/xdmovies/streams.js';
export { scrapeXDMoviesSearch, loadXDMoviesContent } from './providers/xdmovies/search.js';
export { getVadapavStreams } from './providers/vadapav/streams.js';
export { scrapeVadapavSearch, loadVadapavContent } from './providers/vadapav/search.js';

// Provider exports - Internet Archive
export { getInternetArchiveStreams } from './providers/internetarchive/streams.js';
export { scrapeInternetArchiveSearch, loadInternetArchiveContent } from './providers/internetarchive/search.js';

// Provider exports - MkvDrama
export { getMkvDramaStreams } from './providers/mkvdrama/streams.js';
export { scrapeMkvDramaSearch, loadMkvDramaContent } from './providers/mkvdrama/search.js';

// Provider exports - Pixeldrain
export { getPixeldrainStreams } from './providers/pixeldrain/streams.js';

// Provider exports - MkvBase
export { getMkvBaseStreams } from './providers/mkvbase/streams.js';
export { searchMkvBase } from './providers/mkvbase/search.js';

// Resolver exports
export { resolveHttpStreamUrl } from './resolvers/http-resolver.js';
export { decodeString } from './resolvers/link-processor.js';

// Utility exports
export {
    base64Decode,
    base64Encode,
    rot13,
    tryDecodeBase64,
    encodeUrlForStreaming
} from './utils/encoding.js';

export {
    makeRequest,
    getDomains
} from './utils/http.js';

export {
    getResolutionFromName,
    formatSize,
    getIndexQuality,
    getBaseUrl,
    cleanTitle,
    normalizeTitle,
    calculateSimilarity,
    containsWords,
    removeYear,
    generateAlternativeQueries,
    findBestMatch,
    getSortedMatches,
    isStrongTitleMatch
} from './utils/parsing.js';

export {
    extractFilenameFromHeader,
    validateUrl,
    validateSeekableUrl
} from './utils/validation.js';

export {
    isLazyLoadEnabled,
    parseQualityFromText,
    parseSizeFromText,
    parseCodecFromText,
    createPreviewStream,
    formatPreviewStreams
} from './utils/preview-mode.js';
