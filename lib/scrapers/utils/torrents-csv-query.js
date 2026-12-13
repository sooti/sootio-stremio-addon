// Torrents-CSV joins words with '&' and passes them to PostgreSQL to_tsquery.
// User-facing punctuation such as "Law & Order" otherwise creates "Law&&&Order".
export function normalizeTorrentsCsvQuery(query) {
    return String(query ?? '').replace(/[&|!():*<>\\]/g, ' ').replace(/\s+/g, ' ').trim();
}
