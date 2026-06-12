// Centralized language mapping for the entire application
// Maps lowercase language names to their flag emojis or display text
const languageMapping = {
  'dubbed': 'Dubbed',
  'multi audio': 'Multi Audio',
  'multi subs': 'Multi Subs',
  'dual audio': 'Dual Audio',
  'english': '🇬🇧',
  'japanese': '🇯🇵',
  'russian': '🇷🇺',
  'italian': '🇮🇹',
  'portuguese': '🇵🇹',
  'spanish': '🇪🇸',
  'latino': '🇲🇽',
  'korean': '🇰🇷',
  'chinese': '🇨🇳',
  'taiwanese': '🇹🇼',
  'french': '🇫🇷',
  'german': '🇩🇪',
  'dutch': '🇳🇱',
  'hindi': '🇮🇳',
  'telugu': '🇮🇳',
  'tamil': '🇮🇳',
  'polish': '🇵🇱',
  'lithuanian': '🇱🇹',
  'latvian': '🇱🇻',
  'estonian': '🇪🇪',
  'czech': '🇨🇿',
  'slovakian': '🇸🇰',
  'slovenian': '🇸🇮',
  'hungarian': '🇭🇺',
  'romanian': '🇷🇴',
  'bulgarian': '🇧🇬',
  'serbian': '🇷🇸',
  'croatian': '🇭🇷',
  'ukrainian': '🇺🇦',
  'greek': '🇬🇷',
  'danish': '🇩🇰',
  'finnish': '🇫🇮',
  'swedish': '🇸🇪',
  'norwegian': '🇳🇴',
  'turkish': '🇹🇷',
  'arabic': '🇸🇦',
  'persian': '🇮🇷',
  'hebrew': '🇮🇱',
  'vietnamese': '🇻🇳',
  'indonesian': '🇮🇩',
  'malay': '🇲🇾',
  'thai': '🇹🇭'
};

// Export language options (excluding non-selectable meta options)
export const LanguageOptions = {
  key: 'language',
  options: Object.keys(languageMapping).slice(4).map(lang => ({
    key: lang,
    label: `${languageMapping[lang]} ${lang.charAt(0).toUpperCase()}${lang.slice(1)}`
  }))
};

/**
 * Maps language keys to their emoji/display representation
 * @param {string[]} languages - Array of language keys
 * @returns {string[]} Array of mapped emojis/display text
 */
export function mapLanguages(languages) {
  const mapped = languages
      .map(language => languageMapping[language])
      .filter(language => language)
      .sort((a, b) => Object.values(languageMapping).indexOf(a) - Object.values(languageMapping).indexOf(b));
  const unmapped = languages
      .filter(language => !languageMapping[language])
      .sort((a, b) => a.localeCompare(b))
  return [...new Set([].concat(mapped).concat(unmapped))];
}

/**
 * Check if a stream title contains any of the specified languages
 * @param {Object} stream - Stream object with title property
 * @param {string[]} languages - Array of language keys to check
 * @returns {boolean} True if stream contains any of the languages
 */
export function containsLanguage(stream, languages) {
  return languages.map(lang => languageMapping[lang]).some(lang => stream.title.includes(lang));
}

/**
 * Get language key from emoji code
 * @param {string} code - Emoji or display text
 * @returns {string|undefined} Language key or undefined
 */
export function languageFromCode(code) {
  const entry = Object.entries(languageMapping).find(entry => entry[1] === code);
  return entry?.[0];
}

// detectLanguagesFromTitle runs once per scraped result, and it used to rebuild all
// of these regexes (and the blacklist array) on every call — ~7% of a busy worker's
// CPU in profiling. The patterns depend only on the static language mapping, not on
// the title, so compile them once at module load. Behaviour (which regexes, in which
// order) is unchanged.
const BLACKLIST_PATTERNS = [
  /\bno[\s._-]ads?\b/i,        // "No Ads", "No.Ads"
  /\bno[\s._-]logo\b/i,         // "No Logo", "No.Logo"
  /\bno[\s._-]watermark\b/i,   // "No Watermark"
  /\bno[\s._-]subs?\b/i,        // "No Sub", "No.Subs"
  /\bno[\s._-]lang\b/i,         // "No Lang" (e.g., "No Lang Movie")
];
const STANDALONE_MULTI = /\bmulti\b/i;
const MULTI_AUDIO_OR_SUBS = /\bmulti[\s.\-_]*(audio|subs?)\b/i;
const STANDALONE_DUAL = /\bdual\b/i;
const DUAL_AUDIO_PHRASE = /\bdual[\s.\-_]*audio\b/i;

const META_PHRASE_KEYS = ['dubbed', 'multi audio', 'multi subs', 'dual audio'];
const FULL_NAME_WORD_MATCH = new Set(['german', 'french', 'spanish', 'italian', 'russian', 'english', 'polish', 'finnish', 'turkish', 'dutch', 'danish', 'swedish', 'norwegian', 'greek']);

// Compile the regex(es) for a single variation following the original length rules.
function compileVariantRegexes(variant) {
  const esc = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (variant.length <= 2) {
    return [
      new RegExp(`[\\s.\\-_\\[\\(]${esc}[\\s.\\-_\\]\\)]`, 'i'),
      new RegExp(`^${esc}[\\s.\\-_\\]\\)]`, 'i'),
      new RegExp(`[\\s.\\-_\\[\\(]${esc}$`, 'i'),
    ];
  }
  if (variant.length === 3 || FULL_NAME_WORD_MATCH.has(variant)) {
    return [new RegExp(`\\b${esc}\\b`, 'i')];
  }
  return [new RegExp(`\\b${esc}`, 'i')];
}

// Ordered matchers mirroring the original single pass over languageMapping, so the
// returned detection order is identical.
const ORDERED_MATCHERS = Object.keys(languageMapping).map((key) => {
  if (META_PHRASE_KEYS.includes(key)) {
    return { key, meta: true, regex: new RegExp(`\\b${key.replace(/\s+/g, '[\\s.\\-_]+')}\\b`, 'i') };
  }
  const regexes = getLanguageVariations(key).flatMap(compileVariantRegexes);
  return { key, meta: false, isNorwegian: key === 'norwegian', regexes };
});

/**
 * Detect languages from a stream title by looking for language keywords
 * @param {string} title - Stream title to analyze
 * @returns {string[]} Array of detected language keys
 */
export function detectLanguagesFromTitle(title) {
  if (!title) return [];

  const titleLower = title.toLowerCase();
  const detected = [];

  const hasBlacklistedNo = BLACKLIST_PATTERNS.some((pattern) => pattern.test(titleLower));

  // Standalone 'multi'/'dual' (the audio/subs phrases are detected in the main loop).
  if (STANDALONE_MULTI.test(titleLower) && !MULTI_AUDIO_OR_SUBS.test(titleLower)) {
    detected.push('multi');
  }
  if (STANDALONE_DUAL.test(titleLower) && !DUAL_AUDIO_PHRASE.test(titleLower)) {
    detected.push('dual');
  }

  for (const m of ORDERED_MATCHERS) {
    if (m.meta) {
      if (m.regex.test(titleLower)) detected.push(m.key);
      continue;
    }
    if (m.isNorwegian && hasBlacklistedNo) continue;
    if (m.regexes.some((r) => r.test(titleLower))) detected.push(m.key);
  }

  return detected;
}

/**
 * Get common variations/spellings of a language name for detection
 * Includes torrent/usenet scene tags and common abbreviations
 * @param {string} language - Language key
 * @returns {string[]} Array of possible variations to search for
 */
function getLanguageVariations(language) {
  const variations = [language];

  // Add common variations, abbreviations, and torrent/usenet scene tags
  const variationMap = {
    'english': ['english', 'eng', 'en', 'anglais'],
    'spanish': ['spanish', 'español', 'espanol', 'esp', 'spa', 'es', 'castellano'],
    'latino': ['latino', 'latin', 'latam', 'lat', 'spanish latin', 'latin spanish', 'latinoamericano'],
    'french': ['french', 'français', 'francais', 'fre', 'fra', 'fr', 'vf', 'truefrench', 'vff', 'vfq', 'vfi'],
    'german': ['german', 'deutsch', 'ger', 'deu', 'de'],
    'italian': ['italian', 'italiano', 'ita', 'it'],
    'portuguese': ['portuguese', 'português', 'portugues', 'por', 'pt', 'pt-br', 'brazilian', 'brasil'],
    'russian': ['russian', 'русский', 'rus', 'ru'],
    'japanese': ['japanese', '日本語', 'jpn', 'jap', 'jp'],
    'korean': ['korean', '한국어', 'kor', 'kr'],
    'chinese': ['chinese', '中文', 'chi', 'zho', 'cn', 'mandarin', 'cantonese', 'zh'],
    'taiwanese': ['taiwanese', 'taiwan', 'tw'],
    'hindi': ['hindi', 'हिन्दी', 'hin', 'hi'],
    'tamil': ['tamil', 'தமிழ்', 'tam', 'ta'],
    'telugu': ['telugu', 'తెలుగు', 'tel', 'te'],
    'arabic': ['arabic', 'العربية', 'ara', 'ar'],
    'turkish': ['turkish', 'türkçe', 'turkce', 'tur', 'tr'],
    'dutch': ['dutch', 'nederlands', 'dut', 'nld', 'nl', 'flemish', 'vlaams'],
    'polish': ['polish', 'polski', 'pol', 'pl'],
    'czech': ['czech', 'čeština', 'cestina', 'cze', 'ces', 'cz'],
    'hungarian': ['hungarian', 'magyar', 'hun', 'hu'],
    'romanian': ['romanian', 'română', 'romana', 'rum', 'ron', 'ro'],
    'bulgarian': ['bulgarian', 'български', 'bul', 'bg'],
    'serbian': ['serbian', 'српски', 'srp', 'sr'],
    'croatian': ['croatian', 'hrvatski', 'hrv', 'hr'],
    'ukrainian': ['ukrainian', 'українська', 'ukr', 'uk'],
    'greek': ['greek', 'ελληνικά', 'gre', 'ell', 'gr'],
    'danish': ['danish', 'dansk', 'dan', 'da', 'dk'],
    'finnish': ['finnish', 'suomi', 'fin', 'fi'],
    'swedish': ['swedish', 'svenska', 'swe', 'sv', 'se'],
    'norwegian': ['norwegian', 'norsk', 'nor', 'no', 'nb', 'nn'],
    'hebrew': ['hebrew', 'עברית', 'heb', 'he', 'iw'],
    'persian': ['persian', 'فارسی', 'farsi', 'per', 'fas', 'fa'],
    'thai': ['thai', 'ไทย', 'tha', 'th'],
    'vietnamese': ['vietnamese', 'tiếng việt', 'vie', 'vi'],
    'indonesian': ['indonesian', 'bahasa indonesia', 'ind', 'id'],
    'malay': ['malay', 'bahasa melayu', 'may', 'msa', 'ms'],
    'lithuanian': ['lithuanian', 'lietuvių', 'lit', 'lt'],
    'latvian': ['latvian', 'latviešu', 'lav', 'lv'],
    'estonian': ['estonian', 'eesti', 'est', 'et'],
    'slovakian': ['slovakian', 'slovak', 'slovenčina', 'slo', 'slk', 'sk'],
    'slovenian': ['slovenian', 'slovenščina', 'slv', 'sl']
  };

  return variationMap[language] || variations;
}

/**
 * Filter streams by selected languages
 * @param {Object[]} streams - Array of stream objects with title property
 * @param {string[]} selectedLanguages - Array of language keys to filter by
 * @returns {Object[]} Filtered array of streams
 */
export function filterStreamsByLanguage(streams, selectedLanguages) {
  // If no languages selected, return all streams
  if (!selectedLanguages || selectedLanguages.length === 0) {
    return streams;
  }

  // Normalize selected languages to lowercase
  const selected = selectedLanguages.map(lang => String(lang).toLowerCase());

  // Special case: if only English is selected, include streams with no detected language
  const englishOnly = selected.length === 1 && selected[0] === 'english';

  // Check if English is in the selection (for fallback behavior)
  const includesEnglish = selected.includes('english');

  const beforeCount = streams.length;

  const filtered = streams.filter(stream => {
    // Detect languages from title and name
    const text = (stream.title || '') + ' ' + (stream.name || '');
    const detectedLanguages = detectLanguagesFromTitle(text);

    // Also consider page-extracted language information if available
    let combinedLanguages = [...detectedLanguages];
    if (stream.languageInfo && Array.isArray(stream.languageInfo) && stream.languageInfo.length > 0) {
      // Merge page-detected languages with filename-detected languages
      combinedLanguages = [...new Set([...combinedLanguages, ...stream.languageInfo])];
    }

    // If no languages detected:
    // - If English is selected, keep it (most unlabeled content is English)
    // - Otherwise, keep it only if englishOnly mode (for backwards compatibility)
    if (combinedLanguages.length === 0) {
      return includesEnglish || englishOnly;
    }

    // Check if any selected language is in the combined languages
    return selected.some(lang => combinedLanguages.includes(lang));
  });

  if (filtered.length !== beforeCount) {
    console.log(`[LANGUAGE-FILTER] Filtered ${beforeCount - filtered.length} streams by language (${selected.join(', ')}), kept ${filtered.length}`);
  }

  return filtered;
}

/**
 * Render language flags for display in stream titles
 * @param {string[]} languageKeys - Array of language keys
 * @returns {string} String of flag emojis with leading space, or empty string
 */
export function renderLanguageFlags(languageKeys) {
  if (!Array.isArray(languageKeys) || languageKeys.length === 0) return '';

  const unique = Array.from(new Set(languageKeys.map(x => String(x).toLowerCase())));
  const flags = unique
    .map(key => languageMapping[key])
    .filter(value => value && /\p{Emoji}/u.test(value)); // Only include actual emojis

  return flags.length ? ` ${flags.join('')}` : '';
}

export default languageMapping;
