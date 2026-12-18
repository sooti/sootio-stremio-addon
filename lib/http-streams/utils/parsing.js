/**
 * Parsing and string manipulation utilities for HTTP streams
 * Handles resolution detection, quality parsing, title matching, and formatting
 */

/**
 * Extracts resolution from a string name
 * @param {string} name - String containing resolution info
 * @returns {string} Resolution string (2160p, 1080p, 720p, 480p, or 'other')
 */
export function getResolutionFromName(name) {
    if (!name) return 'other';
    const lowerCaseName = name.toLowerCase();
    // Check for more specific resolutions first (higher to lower)
    if (lowerCaseName.includes('2160p')) return '2160p';
    if (lowerCaseName.includes('1080p')) return '1080p';
    if (lowerCaseName.includes('720p')) return '720p';
    if (lowerCaseName.includes('540p')) return '540p';
    if (lowerCaseName.includes('480p')) return '480p';

    // Sites mistype their own resolution tags ("1078p" instead of "1080p" is common on
    // 4KHDHub). Accept a height within 5% of a known tier so a typo degrades to the right
    // tier instead of falling through to the 4k fallback below.
    const heightMatch = lowerCaseName.match(/(\d{3,4})p\b/);
    if (heightMatch) {
        const height = parseInt(heightMatch[1], 10);
        for (const tier of [2160, 1080, 720, 540, 480]) {
            if (Math.abs(height - tier) / tier <= 0.05) return `${tier}p`;
        }
    }

    // Fallback to '4k'/'uhd' only as a STANDALONE token. Without the word boundary this
    // matched the release-group branding baked into every 4KHDHub filename
    // ("...H.264-4kHdHub.Com.mkv"), so any file whose real resolution tag wasn't
    // recognised got served to Stremio labelled 4k — a 1080p file under a 4k badge.
    if (/(?:^|[^a-z0-9])(?:4k|uhd)(?:[^a-z0-9]|$)/.test(lowerCaseName)) return '2160p';
    return 'other';
}

/**
 * Formats a size in bytes to human-readable format
 * @param {number} size - Size in bytes
 * @returns {string} Formatted size string
 */
export function formatSize(size) {
    if (!size) return '0 B';
    const i = Math.floor(Math.log(size) / Math.log(1024));
    return Number((size / Math.pow(1024, i)).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}

/**
 * Extracts quality number from a string
 * @param {string} str - String containing quality info
 * @returns {number} Quality number (defaults to 2160 if not found)
 */
export function getIndexQuality(str) {
    const match = (str || '').match(/(\d{3,4})[pP]/);
    return match ? parseInt(match[1]) : 2160;
}

/**
 * Extracts base URL (protocol + host) from a URL
 * @param {string} url - Full URL
 * @returns {string} Base URL or empty string if invalid
 */
export function getBaseUrl(url) {
    try {
        const urlObj = new URL(url);
        return `${urlObj.protocol}//${urlObj.host}`;
    } catch (e) {
        return '';
    }
}

/**
 * Cleans a title by extracting quality and codec information
 * @param {string} title - Title to clean
 * @returns {string} Cleaned title with quality tags
 */
export function cleanTitle(title) {
    const parts = title.split(/[.\-_]/);

    const qualityTags = ['WEBRip', 'WEB-DL', 'WEB', 'BluRay', 'HDRip', 'DVDRip', 'HDTV', 'CAM', 'TS', 'R5', 'DVDScr', 'BRRip', 'BDRip', 'DVD', 'PDTV', 'HD'];
    const audioTags = ['AAC', 'AC3', 'DTS', 'MP3', 'FLAC', 'DD5', 'EAC3', 'Atmos'];
    const subTags = ['ESub', 'ESubs', 'Subs', 'MultiSub', 'NoSub', 'EnglishSub', 'HindiSub'];
    const codecTags = ['x264', 'x265', 'H264', 'HEVC', 'AVC'];

    const startIndex = parts.findIndex(part =>
        qualityTags.some(tag => part.toLowerCase().includes(tag.toLowerCase()))
    );

    const endIndex = parts.map((part, index) => {
        const hasTag = [...subTags, ...audioTags, ...codecTags].some(tag =>
            part.toLowerCase().includes(tag.toLowerCase())
        );
        return hasTag ? index : -1;
    }).filter(index => index !== -1).pop() || -1;

    if (startIndex !== -1 && endIndex !== -1 && endIndex >= startIndex) {
        return parts.slice(startIndex, endIndex + 1).join('.');
    } else if (startIndex !== -1) {
        return parts.slice(startIndex).join('.');
    } else {
        return parts.slice(-3).join('.');
    }
}

/**
 * Normalize title for better matching
 * @param {string} title - Title to normalize
 * @returns {string} Normalized title
 */
export function normalizeTitle(title) {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')  // Remove special characters
        .replace(/\s+/g, ' ')          // Normalize whitespace
        .trim();
}

/**
 * Calculate similarity between two strings using Levenshtein distance
 * @param {string} str1 - First string
 * @param {string} str2 - Second string
 * @returns {number} Similarity score (0-1)
 */
export function calculateSimilarity(str1, str2) {
    const s1 = normalizeTitle(str1);
    const s2 = normalizeTitle(str2);

    if (s1 === s2) return 1.0;

    const len1 = s1.length;
    const len2 = s2.length;

    if (len1 === 0) return len2 === 0 ? 1.0 : 0.0;
    if (len2 === 0) return 0.0;

    const matrix = Array(len1 + 1).fill().map(() => Array(len2 + 1).fill(0));

    for (let i = 0; i <= len1; i++) matrix[i][0] = i;
    for (let j = 0; j <= len2; j++) matrix[0][j] = j;

    for (let i = 1; i <= len1; i++) {
        for (let j = 1; j <= len2; j++) {
            const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
            matrix[i][j] = Math.min(
                matrix[i - 1][j] + 1,      // deletion
                matrix[i][j - 1] + 1,      // insertion
                matrix[i - 1][j - 1] + cost // substitution
            );
        }
    }

    const maxLen = Math.max(len1, len2);
    return (maxLen - matrix[len1][len2]) / maxLen;
}

/**
 * Check if query words are meaningfully contained in title
 * @param {string} title - Title to search in
 * @param {string} query - Query to search for
 * @returns {boolean} True if all significant query words are contained in title
 */
export function containsWords(title, query) {
    const titleWords = normalizeTitle(title).split(' ').filter(w => w.length > 0);
    const queryWords = normalizeTitle(query).split(' ').filter(w => w.length > 0);

    // Filter out very short stop words from query (unless query is mostly short words)
    const stopWords = new Set(['a', 'an', 'the', 'is', 'in', 'on', 'at', 'to', 'of', 'for', 'and', 'or', 'it']);
    const significantQueryWords = queryWords.filter(w => w.length >= 3 || !stopWords.has(w));

    // If no significant words remain, use original query words
    const wordsToMatch = significantQueryWords.length > 0 ? significantQueryWords : queryWords;

    return wordsToMatch.every(queryWord => {
        // Skip very short words entirely for containment check
        if (queryWord.length < 2) return true;

        return titleWords.some(titleWord => {
            // Exact match
            if (titleWord === queryWord) return true;

            // For longer words (4+ chars), allow prefix matching (plurals, "-ing"/
            // "-ed" extensions, hyphen-stripped compounds like "spiderman"/"spider")
            // but require the match to sit at the START of the word, not buried
            // anywhere inside it. A plain .includes() here let a query word match
            // as a coincidental infix of a totally unrelated word — concretely,
            // "Troy" (2004) matched "deSTROYer"/"deSTROYed" in show titles like
            // "3 Body Problem" and "Dr. STONE" because "troy" is literally the last
            // four letters of "destroy". Prefix-only still allows the legitimate
            // wordform variations while rejecting mid-word coincidences like this.
            if (queryWord.length >= 4 && titleWord.length >= 4) {
                if (titleWord.startsWith(queryWord) || queryWord.startsWith(titleWord)) {
                    const minLen = Math.min(titleWord.length, queryWord.length);
                    return minLen >= 4;
                }
            }

            // For 3-char words, require exact match or start-of-word match
            if (queryWord.length === 3) {
                return titleWord === queryWord || titleWord.startsWith(queryWord) || queryWord.startsWith(titleWord);
            }

            return false;
        });
    });
}

/**
 * Helper function to remove year from title
 * @param {string} title - Title with possible year
 * @returns {string} Title without year
 */
export function removeYear(title) {
    // Remove year patterns like (2023), [2023], 2023 at the end
    return title
        .replace(/[\(\[]?\d{4}[\)\]]?$/g, '')
        .replace(/\s+\d{4}$/g, '')
        .trim();
}

/**
 * Helper function to generate alternative query variations
 * @param {string} title - Primary title
 * @param {string|null} originalTitle - Original title (optional)
 * @returns {string[]} Array of alternative query strings
 */
export function generateAlternativeQueries(title, originalTitle = null) {
    const queries = [];

    if (title) {
        queries.push(title);
        queries.push(removeYear(title));

        // Remove special characters
        const cleaned = title.replace(/[^a-zA-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleaned !== title) {
            queries.push(cleaned);
        }

        // Split compound titles on colon, dash, or em-dash to get base title
        // e.g. "Akhanda 2: Thaandavam" → "Akhanda 2", "Thaandavam"
        // e.g. "Movie - The Sequel" → "Movie", "The Sequel"
        const splitMatch = title.match(/^(.+?)\s*[:–—-]\s*(.+)$/);
        if (splitMatch) {
            const [, part1, part2] = splitMatch;
            const trimmedPart1 = part1.trim();
            const trimmedPart2 = part2.trim();
            // Add the first part (main title) as a query
            if (trimmedPart1 && trimmedPart1.length >= 3) {
                queries.push(trimmedPart1);
                queries.push(removeYear(trimmedPart1));
            }
            // Add the second part (subtitle) as a query if it's substantial
            if (trimmedPart2 && trimmedPart2.length >= 5) {
                queries.push(trimmedPart2);
                queries.push(removeYear(trimmedPart2));
            }
        }
    }

    // Add original title if different
    if (originalTitle && originalTitle !== title) {
        queries.push(originalTitle);
        queries.push(removeYear(originalTitle));
    }

    // Return unique queries
    return [...new Set(queries)].filter(Boolean);
}

/**
 * Find best matching result from search results
 * @param {Array} results - Array of search results with title property
 * @param {string} query - Query string to match against
 * @returns {Object|null} Best matching result or null
 */
export function findBestMatch(results, query) {
    const sorted = getSortedMatches(results, query);
    return sorted.length > 0 ? sorted[0] : null;
}

// Title-word "noise" tokens: release/format/season/episode/quality/language markers
// that legitimately appear in a site/file title but are NOT part of the actual name.
// These are ignored when deciding whether a candidate title has "extra" real words.
const TITLE_NOISE_WORDS = new Set([
    'season', 'seasons', 'episode', 'episodes', 'ep', 'complete', 'series', 'pack',
    'part', 'vol', 'volume', 'collection', 'duology', 'trilogy', 'saga', 'chapter',
    'added', 'uncut', 'extended', 'remastered', 'unrated', 'directors', 'director', 'cut',
    'edition', 'version', 'ver', 'web', 'webrip', 'webdl', 'dl', 'bluray', 'blu',
    'ray', 'hdrip', 'hdtv', 'dvdrip', 'brrip', 'bdrip', 'cam', 'hevc', 'avc',
    'x264', 'x265', 'h264', 'h265', 'dual', 'multi', 'audio', 'sub', 'subs',
    'esub', 'esubs', 'hd', 'uhd', 'sd', 'full', 'download', 'watch', 'online', 'free',
    // audio / codec / source release markers
    'ddp', 'dd', 'aac', 'ac3', 'atmos', 'dts', 'remux', 'proper', 'repack', 'imax',
    'ds4k', 'web-dl', 'webdl', '10bit', '8bit', 'hdr', 'dv', 'dovi', 'hdr10',
    // common language markers
    'hindi', 'english', 'tamil', 'telugu', 'malayalam', 'kannada', 'bengali',
    'marathi', 'punjabi', 'gujarati', 'urdu', 'spanish', 'french', 'german',
    'italian', 'portuguese', 'chinese', 'japanese', 'korean', 'russian', 'arabic',
    'dubbed', 'subbed', 'original', 'netflix', 'amzn', 'amazon', 'hotstar', 'disney',
    'eng', 'jpn',
    // industry / category tags common on regional movie sites
    'hollywood', 'bollywood', 'tollywood', 'kollywood', 'mollywood',
]);

// Only LEADING articles are tolerated as a difference between titles (e.g. "The Office"
// vs "Office"). Internal prepositions ("in", "of", "on", ...) are KEPT significant so that
// distinct titles like "In The Dark" do not collapse onto "Dark".
const LEADING_ARTICLES = new Set(['a', 'an', 'the']);

// Region/version qualifiers carried by show titles ("The Office US", "Shameless UK").
// Treated as allowed extras so a region-less query ("The Office") still matches a
// region-tagged release — but a region-SPECIFIED query won't match a different region
// (guarded in isStrongTitleMatch).
const REGION_TAGS = new Set(['us', 'usa', 'uk', 'au', 'aus', 'ca', 'nz', 'gb']);

// Tokens that are structural/format noise (numbers, years, season/episode/quality codes).
function isNoiseTitleToken(word) {
    if (!word) return true;
    if (/^\d+$/.test(word)) return true;                 // bare numbers (season/episode/part/year)
    if (/^(19|20)\d{2}$/.test(word)) return true;        // year
    if (/^s\d{1,2}(e\d{1,3})?$/.test(word)) return true; // s01 / s01e01
    if (/^e\d{1,3}$/.test(word)) return true;            // e01
    if (/^\d{3,4}p$/.test(word)) return true;            // 720p / 1080p / 2160p
    if (/^\d+k$/.test(word)) return true;                // 4k / 2k
    if (/^\d+(\.\d+)?(kb|mb|gb|tb)$/.test(word)) return true; // file sizes: 470mb / 1gb / 2gb (2.6gb -> "6gb" after normalize)
    if (/^\d{1,2}bit$/.test(word)) return true;          // 10bit / 8bit
    return TITLE_NOISE_WORDS.has(word);
}

// Tokenize a title to its significant words: normalize, drop a single leading article,
// keep everything else (internal prepositions stay — they distinguish real titles).
function titleTokens(str) {
    const toks = normalizeTitle(String(str || '')).split(' ').filter(Boolean);
    if (toks.length > 1 && LEADING_ARTICLES.has(toks[0])) {
        return toks.slice(1);
    }
    return toks;
}

/**
 * Strict title-equivalence gate. Returns true only when `title` plausibly refers to the
 * SAME work as `query` — i.e. every query word is present AND the candidate does not
 * introduce extra real (non-noise) title words beyond what the query length allows.
 *
 * This rejects loose substring/contains matches such as "A Tale Dark & Grimm",
 * "Bright Eyes In The Dark", or "In The Dark" when searching for "Dark", which a
 * contains/overlap based scorer would otherwise accept.
 *
 * @param {string} title - Candidate title (site or filename title)
 * @param {string} query - Requested title (e.g. Cinemeta name)
 * @returns {boolean}
 */
export function isStrongTitleMatch(title, query) {
    if (!title || !query) return false;

    // Strip anything after the first opening bracket/paren/brace — usually year/qualifier metadata.
    const core = String(title).split(/[\(\[\{]/)[0];

    const qw = titleTokens(query);
    if (qw.length === 0) return false;

    const tw = titleTokens(core);
    if (tw.length === 0) return false;

    const twSet = new Set(tw);
    const qwSet = new Set(qw);

    // Every query word must appear in the candidate title (exact, or a substantial
    // substring match for longer words to tolerate minor spelling joins).
    const allQueryPresent = qw.every(w =>
        twSet.has(w) ||
        tw.some(t => t.length >= 4 && w.length >= 4 && (t.includes(w) || w.includes(t)))
    );
    if (!allQueryPresent) return false;

    // Region conflict: if the query names a region (e.g. "The Office UK") and the candidate
    // names a DIFFERENT one ("The Office US"), they are different shows — reject.
    const qRegions = qw.filter(w => REGION_TAGS.has(w));
    const tRegions = tw.filter(w => REGION_TAGS.has(w));
    if (qRegions.length && tRegions.length && !tRegions.some(r => qRegions.includes(r))) {
        return false;
    }

    // Count extra REAL words in the candidate that aren't in the query and aren't noise.
    // Articles (a/an/the) are ignored anywhere — site titles often carry them mid-string
    // ("Download A Minecraft Movie"). Internal prepositions (in/of/on) stay significant.
    // Region tags (us/uk/...) are allowed extras so a region-less query matches a
    // region-tagged release ("The Office" -> "The Office US").
    const extras = tw.filter(w => !qwSet.has(w) && !isNoiseTitleToken(w) && !LEADING_ARTICLES.has(w) && !REGION_TAGS.has(w));
    const allowedExtra = qw.length <= 2 ? 0 : Math.ceil(qw.length / 2);
    return extras.length <= allowedExtra;
}

/**
 * Sort search results by similarity to query
 * @param {Array} results - Array of search results with title property
 * @param {string} query - Query string to match against
 * @param {Object} options - Optional configuration
 * @param {number} options.minScore - Minimum score threshold (default: 35)
 * @param {boolean} options.skipStrongGate - Disable the strict title-equivalence gate
 * @returns {Array} Sorted array of results with score property (filtered by minScore)
 */
export function getSortedMatches(results, query, options = {}) {
    const { minScore = 35, skipStrongGate = false } = options;

    if (results.length === 0) return [];

    const normalizedQuery = normalizeTitle(query);
    const queryWords = normalizedQuery.split(' ').filter(w => w.length > 0);

    // Score each result
    const scoredResults = results.map(result => {
        let score = 0;

        // Guard against missing title
        if (!result.title || !query) {
            return { ...result, score: 0 };
        }

        const normalizedTitle = normalizeTitle(result.title);
        const titleWords = normalizedTitle.split(' ').filter(w => w.length > 0);

        // Exact match gets highest score
        if (normalizedTitle === normalizedQuery) {
            score += 100;
        }

        // EXACT PREFIX MATCH BONUS (0-40 points)
        // If query matches the START of the title exactly (before any delimiter like parens, brackets, etc.)
        // This helps "Love Design" match "Love Design (Uncut Ver.)" over "Love Designer"
        const titleWithoutSuffix = normalizedTitle
            .replace(/\s*[\(\[\-–—:].*$/, '')  // Remove everything after (, [, -, :, etc.
            .trim();
        if (titleWithoutSuffix === normalizedQuery) {
            score += 40;  // Strong bonus for exact prefix match
        }

        // EXACT WORD BOUNDARY MATCH (0-25 points)
        // Check if all query words match title words exactly (not as substrings of longer words)
        // This penalizes "Love Designer" when searching for "Love Design" because "Designer" ≠ "Design"
        const allWordsExactMatch = queryWords.every(qw =>
            titleWords.some(tw => tw === qw)
        );
        if (allWordsExactMatch) {
            score += 25;
        }

        // Similarity score (0-50 points)
        const similarity = calculateSimilarity(result.title, query);
        if (!isNaN(similarity)) {
            score += similarity * 50;
        }

        // Word containment bonus (0-30 points)
        if (containsWords(result.title, query)) {
            score += 30;
        }

        // Prefer shorter titles (closer matches) (0-10 points)
        const lengthDiff = Math.abs(result.title.length - query.length);
        const lengthScore = Math.max(0, 10 - lengthDiff / 5);
        if (!isNaN(lengthScore)) {
            score += lengthScore;
        }

        // Year extraction bonus - prefer titles with years
        if (result.title.match(/\((19|20)\d{2}\)/)) {
            score += 5;
        }

        return { ...result, score: isNaN(score) ? 0 : score };
    });

    // Sort by score (highest first)
    scoredResults.sort((a, b) => (b.score || 0) - (a.score || 0));

    console.log('\nTitle matching scores:');
    scoredResults.slice(0, 5).forEach((result, index) => {
        const scoreDisplay = (result.score !== undefined && result.score !== null) ? result.score.toFixed(1) : 'N/A';
        console.log(`${index + 1}. ${result.title} (Score: ${scoreDisplay})`);
    });

    // Filter out results below minimum score threshold
    const filteredResults = scoredResults.filter(result => (result.score || 0) >= minScore);

    if (filteredResults.length < scoredResults.length) {
        console.log(`[Matching] Filtered out ${scoredResults.length - filteredResults.length} results below score threshold (${minScore})`);
    }

    // STRICT TITLE GATE: drop loose matches whose title is not actually the requested work
    // (e.g. "A Tale Dark & Grimm" / "Bright Eyes In The Dark" for query "Dark"). This is what
    // keeps unrelated-but-word-overlapping shows out of the results and stops providers from
    // loading the wrong page (wrong-video / 404 on selection).
    if (!skipStrongGate) {
        const strong = filteredResults.filter(result => isStrongTitleMatch(result.title, query));
        if (strong.length > 0) {
            if (strong.length < filteredResults.length) {
                console.log(`[Matching] Strict title gate kept ${strong.length}/${filteredResults.length} matches for "${query}"`);
            }
            return strong;
        }
        if (filteredResults.length > 0) {
            console.log(`[Matching] No strong title match for "${query}" — dropping ${filteredResults.length} loose match(es) to avoid unrelated content`);
        }
        return [];
    }

    return filteredResults;
}

/**
 * Reads the expiry that a signed/presigned URL carries in its own query string.
 *
 * Hosters behind HubCloud/HubDrive hand out Cloudflare R2 (S3-compatible) presigned
 * URLs whose lifetime is embedded in the link itself — HubCloud currently signs with
 * X-Amz-Expires=28800 (8h). Nothing about the URL string changes when it dies, so a
 * cache that only knows its own TTL will happily serve a link that 403s with
 * `<Code>ExpiredRequest</Code>`; the player then never gets a 206 and playback fails.
 *
 * @param {string} url - URL that may carry signature expiry parameters
 * @returns {number|null} Absolute expiry as epoch ms, or null when the URL is unsigned
 *                        (workers.dev / hubcdn direct links) or carries no readable expiry
 */
export function getSignedUrlExpiryMs(url) {
    if (!url || typeof url !== 'string') return null;

    let params;
    try {
        params = new URL(url).searchParams;
    } catch {
        return null;
    }

    // AWS SigV4 presigned (Cloudflare R2, S3, Backblaze): signing instant + lifetime.
    // X-Amz-Date is ISO8601 basic format, e.g. 20260724T035744Z.
    const amzDate = params.get('X-Amz-Date');
    const amzExpires = params.get('X-Amz-Expires');
    if (amzDate && amzExpires) {
        const m = amzDate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
        const lifetimeSec = parseInt(amzExpires, 10);
        if (m && Number.isFinite(lifetimeSec) && lifetimeSec > 0) {
            const signedAt = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
            return signedAt + lifetimeSec * 1000;
        }
    }

    // CloudFront-style / ad-hoc token links: an absolute deadline in seconds or ms.
    // Only trust values that land in a plausible window (2020..2050) so that unrelated
    // params which happen to be named "expires" can't poison the result.
    const MIN_PLAUSIBLE_MS = Date.UTC(2020, 0, 1);
    const MAX_PLAUSIBLE_MS = Date.UTC(2050, 0, 1);
    for (const key of ['Expires', 'expires', 'Expiry', 'expiry', 'expire']) {
        const raw = params.get(key);
        if (!raw || !/^\d+$/.test(raw)) continue;
        const n = parseInt(raw, 10);
        if (!Number.isFinite(n)) continue;
        const asMs = raw.length >= 13 ? n : n * 1000;
        if (asMs >= MIN_PLAUSIBLE_MS && asMs <= MAX_PLAUSIBLE_MS) return asMs;
    }

    return null;
}

/**
 * Whether a resolved URL is still safe to hand to a player.
 *
 * Requires not just "not yet expired" but a margin of remaining life, because the URL
 * has to survive the whole playback session, not only the first byte range request.
 *
 * @param {string} url - Resolved stream URL
 * @param {number} marginMs - Remaining lifetime required, in ms
 * @returns {boolean} True when unsigned, or signed with more than marginMs left
 */
export function isSignedUrlStillFresh(url, marginMs = 0) {
    const expiresAt = getSignedUrlExpiryMs(url);
    if (expiresAt === null) return true; // unsigned link — no embedded deadline to honour
    return Date.now() + marginMs < expiresAt;
}

/**
 * True when a scraped URL looks like a WordPress post/page (HTML), not an attachment.
 * Search pages embed poster images whose filenames reuse the post slug
 * (`/wp-content/uploads/2025/12/download-<slug>.jpg`), so slug-based link regexes
 * pick them up as "posts" and the matcher can choose an image over the real page.
 * @param {string} url
 * @returns {boolean}
 */
export function isLikelyPostPageUrl(url) {
    if (!url || typeof url !== 'string') return false;
    let pathname;
    try {
        pathname = new URL(url).pathname.toLowerCase();
    } catch {
        return false;
    }
    if (/\/wp-(content|includes|json|admin)\//.test(pathname)) return false;
    if (/\.(jpe?g|png|gif|webp|avif|svg|bmp|ico|css|js|json|xml|txt|pdf|zip|rar|mp4|mkv|webm)$/.test(pathname)) return false;
    return true;
}
