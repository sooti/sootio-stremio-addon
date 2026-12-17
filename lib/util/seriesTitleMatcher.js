// util/seriesTitleMatcher.js
import PTT from './parse-torrent-title.js';
import { isStrongTitleMatch } from '../http-streams/utils/parsing.js';

const _normalizeCache = new Map();
const NORMALIZE_CACHE_MAX = 20000;

export function normalizeForMatch(str) {
  if (!str || typeof str !== 'string') return '';
  const cached = _normalizeCache.get(str);
  if (cached !== undefined) return cached;
  let normalized = str;
  try {
    normalized = normalized.normalize('NFD').replace(/\p{Diacritic}/gu, '');
  } catch (e) {
    normalized = normalized.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }
  // Replace any sequence of non-alphanumeric characters with a space to
  // avoid mismatches on punctuation (e.g., "Smackdown!" vs "Smackdown").
  // This keeps matching behavior consistent with other normalizers in the codebase.
  normalized = normalized.replace(/[^a-zA-Z0-9]+/g, ' ').trim().toLowerCase();
  if (_normalizeCache.size >= NORMALIZE_CACHE_MAX) {
    _normalizeCache.delete(_normalizeCache.keys().next().value);
  }
  _normalizeCache.set(str, normalized);
  return normalized;
}

function escapeToken(t) {
  return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const _seriesTitleRegexCache = new Map();
const SERIES_TITLE_REGEX_CACHE_MAX = 2000;

export function makeSeriesTitleRegex(title) {
  if (!title || typeof title !== 'string') return null;
  const cached = _seriesTitleRegexCache.get(title);
  if (cached !== undefined) return cached;
  const norm = normalizeForMatch(title);
  if (!norm) return null;
  const tokens = norm.split(' ').map(escapeToken);
  const tokenPattern = tokens.join('[\\s._\\-:\/\\\\]+');
  const lookahead =
    '(?=(?:[\\s._\\-:\/\\\\]*' +
      '(?:' +
        's\\d{1,2}e\\d{1,2}' +
        '|\\d{1,2}x\\d{1,2}' +
        '|ep\\.?\\s?\\d{1,3}' +
        '|\\b\\d{4}\\b' +
        '|\\b(?:720p|1080p|2160p|2160p|480p)\\b' +
        '|\\(|\\[|$' +
      ')' +
    '))';
  const rx = new RegExp(`(?:^|[^a-z0-9])${tokenPattern}${lookahead}`, 'i');
  if (_seriesTitleRegexCache.size >= SERIES_TITLE_REGEX_CACHE_MAX) {
    _seriesTitleRegexCache.delete(_seriesTitleRegexCache.keys().next().value);
  }
  _seriesTitleRegexCache.set(title, rx);
  return rx;
}

export function matchesSeriesTitle(candidate, canonicalTitle) {
  if (!canonicalTitle) return true;
  const rx = makeSeriesTitleRegex(canonicalTitle);
  if (!rx) return true;
  const values = [];
  if (!candidate) return false;
  if (typeof candidate === 'string') values.push(candidate);
  else if (typeof candidate === 'object') {
    ['name', 'title', 'searchableName', 'path'].forEach(k => {
      if (candidate[k]) values.push(candidate[k]);
    });
    if (candidate.searchableName && candidate.name) {
      values.push(`${candidate.searchableName} ${candidate.name}`, `${candidate.name} ${candidate.searchableName}`);
    }
    if (candidate.files && Array.isArray(candidate.files)) {
      for (let i = 0; i < Math.min(6, candidate.files.length); i++) {
        if (candidate.files[i].path) values.push(candidate.files[i].path);
        if (candidate.files[i].name) values.push(candidate.files[i].name);
      }
    }
  }
  for (const raw of values) {
    if (!raw) continue;
    const norm = normalizeForMatch(raw);
    // Two conditions must hold: (1) the canonical title tokens appear immediately before an
    // episode/year/quality marker (the original adjacency regex), AND (2) the parsed release
    // name is STRONGLY the requested show — not the canonical title merely appearing as the
    // tail of a longer, different title (e.g. "In The Dark" / "Bright Eyes In The Dark" for
    // query "Dark"). Without (2) those unrelated shows leaked through into series results.
    if (!rx.test(norm)) continue;
    const parsedTitle = PTT.parse(raw).title || raw;
    if (isStrongTitleMatch(parsedTitle, canonicalTitle)) return true;
  }
  return false;
}

// Compiling these 4 regexes per call was a top event-loop cost: hasEpisodeMarker runs
// once per candidate file/title, so a single series request recompiles them thousands
// of times for the same season/episode. Cache the compiled patterns by season|episode
// (few distinct keys; non-global regexes have no lastIndex state, so reuse is safe).
const _episodeMarkerCache = new Map(); // "season|episode" -> RegExp[]
const EPISODE_MARKER_CACHE_MAX = 500;

export function hasEpisodeMarker(str, season, episode) {
  if (!str) return false;
  const cacheKey = `${season}|${episode}`;
  let patterns = _episodeMarkerCache.get(cacheKey);
  if (!patterns) {
    const s = String(season).padStart(2, '0');
    const e = String(episode).padStart(2, '0');
    patterns = [
      new RegExp(`[sS][\\W_]*${s}[\\W_]*[eE][\\W_]*${e}`),
      new RegExp(`\\b${Number(season)}[\\W_]*x[\\W_]*${e}\\b`, 'i'),
      new RegExp(`\\b[eE]p?\\.?\\s*${Number(episode)}\\b`, 'i'),
      new RegExp(`${s}[\\W_]*[eE][\\W_]*${e}`, 'i')
    ];
    if (_episodeMarkerCache.size >= EPISODE_MARKER_CACHE_MAX) {
      _episodeMarkerCache.delete(_episodeMarkerCache.keys().next().value);
    }
    _episodeMarkerCache.set(cacheKey, patterns);
  }
  return patterns.some(rx => rx.test(str));
}
