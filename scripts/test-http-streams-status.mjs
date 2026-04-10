/**
 * HTTP Streams Health Check
 * Tests all HTTP providers and writes status to /http-streams-status
 * Run twice daily via scheduler
 */

import 'dotenv/config';
import axios from 'axios';
import { getCineDozeStreams } from '../lib/http-streams.js';
import { get4KHDHubStreams } from '../lib/http-streams.js';
import { getHDHub4uStreams } from '../lib/http-streams.js';
import { getMKVCinemasStreams } from '../lib/http-streams.js';
import { getXDMoviesStreams } from '../lib/http-streams.js';
import { getVixSrcStreams } from '../lib/http-streams.js';
import { getMalluMvStreams } from '../lib/http-streams.js';
import { getMoviesModStreams } from '../lib/http-streams.js';
import { getMoviesLeechStreams } from '../lib/http-streams.js';
import { getAnimeFlixStreams } from '../lib/http-streams.js';
import fs from 'fs';
import path from 'path';

// Test content (The Godfather - widely available)
const TEST_MOVIE = {
  imdbId: 'tt0068646',
  title: 'The Godfather',
  type: 'movie'
};

// HTTP providers to test
const PROVIDERS = [
  { name: 'CineDoze', fn: getCineDozeStreams },
  { name: '4KHDHub', fn: get4KHDHubStreams },
  { name: 'HDHub4u', fn: getHDHub4uStreams },
  { name: 'MKVCinemas', fn: getMKVCinemasStreams },
  { name: 'XDMovies', fn: getXDMoviesStreams },
  { name: 'VixSrc', fn: getVixSrcStreams },
  { name: 'MalluMv', fn: getMalluMvStreams },
  { name: 'MoviesMod', fn: getMoviesModStreams },
  { name: 'MoviesLeech', fn: getMoviesLeechStreams },
  { name: 'AnimeFlix', fn: getAnimeFlixStreams },
];

async function testProvider(provider) {
  const timeout = 30000; // 30s timeout per provider
  
  try {
    const promise = provider.fn(TEST_MOVIE.imdbId, TEST_MOVIE.type, null, null, {});
    const result = await Promise.race([
      promise,
      new Promise((_, reject) => 
        setTimeout(() => reject(new Error('Timeout')), timeout)
      )
    ]);

    const hasStreams = Array.isArray(result) && result.length > 0;
    
    return {
      name: provider.name,
      status: hasStreams ? 'working' : 'no-content',
      streams: hasStreams ? result.length : 0,
      error: null,
      testedAt: new Date().toISOString()
    };
  } catch (err) {
    return {
      name: provider.name,
      status: 'failed',
      streams: 0,
      error: err.message,
      testedAt: new Date().toISOString()
    };
  }
}

async function runHealthCheck() {
  console.log('[HTTP-HEALTH] Starting health check at', new Date().toISOString());
  console.log(`[HTTP-HEALTH] Testing ${PROVIDERS.length} providers...`);
  
  const results = await Promise.all(
    PROVIDERS.map(provider => testProvider(provider))
  );

  const summary = {
    timestamp: new Date().toISOString(),
    testContent: TEST_MOVIE,
    results,
    summary: {
      total: results.length,
      working: results.filter(r => r.status === 'working').length,
      noContent: results.filter(r => r.status === 'no-content').length,
      failed: results.filter(r => r.status === 'failed').length,
      successRate: `${Math.round(results.filter(r => r.status === 'working').length / results.length * 100)}%`
    }
  };

  // Format as markdown for readability
  const markdown = generateMarkdownReport(summary);
  
  // Write to status file
  const statusPath = '/http-streams-status';
  fs.writeFileSync(statusPath, markdown, 'utf8');
  
  // Also write JSON for parsing
  fs.writeFileSync(statusPath + '.json', JSON.stringify(summary, null, 2), 'utf8');
  
  console.log('[HTTP-HEALTH] Health check complete');
  console.log(markdown);
  
  return summary;
}

function generateMarkdownReport(summary) {
  const { working, noContent, failed, total, successRate } = summary.summary;
  const timestamp = new Date(summary.timestamp).toLocaleString();
  
  let report = `# HTTP Streams Health Report\n\n`;
  report += `**Last Updated:** ${timestamp}\n`;
  report += `**Test Content:** ${summary.testContent.title} (${summary.testContent.imdbId})\n\n`;
  
  report += `## Summary\n`;
  report += `- ✅ **Working:** ${working}/${total}\n`;
  report += `- ⚠️ **No Content:** ${noContent}/${total}\n`;
  report += `- ❌ **Failed:** ${failed}/${total}\n`;
  report += `- 📊 **Success Rate:** ${successRate}\n\n`;
  
  report += `## Provider Status\n\n`;
  
  // Group by status
  const byStatus = {
    working: summary.results.filter(r => r.status === 'working'),
    'no-content': summary.results.filter(r => r.status === 'no-content'),
    failed: summary.results.filter(r => r.status === 'failed')
  };
  
  if (byStatus.working.length > 0) {
    report += `### ✅ Working\n`;
    byStatus.working.forEach(r => {
      report += `- **${r.name}** - ${r.streams} streams found\n`;
    });
    report += `\n`;
  }
  
  if (byStatus['no-content'].length > 0) {
    report += `### ⚠️ No Content Available\n`;
    byStatus['no-content'].forEach(r => {
      report += `- **${r.name}** - content not indexed\n`;
    });
    report += `\n`;
  }
  
  if (byStatus.failed.length > 0) {
    report += `### ❌ Failed\n`;
    byStatus.failed.forEach(r => {
      report += `- **${r.name}** - ${r.error}\n`;
    });
    report += `\n`;
  }
  
  report += `---\n`;
  report += `*Automated test results. Test runs twice daily at 6am and 6pm UTC.*\n`;
  
  return report;
}

// Run the check
runHealthCheck()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('[HTTP-HEALTH] Error:', err.message);
    process.exit(1);
  });

// Timeout after 5 minutes total
setTimeout(() => {
  console.error('[HTTP-HEALTH] Health check timeout (5 min)');
  process.exit(1);
}, 5 * 60 * 1000);
