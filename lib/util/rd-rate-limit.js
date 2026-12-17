// Token-bucket + concurrency limiter for Real-Debrid API calls
// Real-Debrid limits: 250 requests per minute
// Defaults can be tuned via env: RD_RATE_PER_MINUTE, RD_CONCURRENCY, RD_MAX_RETRIES

class RdRateLimiter {
  constructor({ ratePerMinute = 250, concurrency = 50, maxRetries = 5, maxQueueSize = 500 } = {}) {
    this.ratePerMinute = Math.max(1, Number(ratePerMinute) || 250);
    this.capacity = this.ratePerMinute;
    this.tokens = this.ratePerMinute;
    this.queue = [];
    this.running = 0;
    this.concurrency = Math.min(concurrency, 40); // Increased from 15 - allows higher throughput while still protecting the API
    this.maxRetries = maxRetries;
    this.maxQueueSize = maxQueueSize; // Prevent queue from growing indefinitely
    this.consecutive429s = 0; // Track consecutive 429 errors
    this.rateLimitAbort = false; // Flag to abort cache checking
    this.requestTimeout = 15000; // 15 second timeout per request - reduced from 60s to fail fast

    // Refill the token bucket from the configured ratePerMinute. The old code hard-coded
    // 5 tokens / 1.2s (250/min) regardless of RD_RATE_PER_MINUTE, so setting 55/min only
    // shrank the burst capacity while refill stayed at 250/min per worker — four workers
    // then emitted up to 1000 RD requests/min and triggered a 429 storm. Refill
    // proportionally to elapsed wall time so the configured budget is actually honored.
    this.lastRefillAt = Date.now();
    this.refillInterval = setInterval(() => {
      const now = Date.now();
      const elapsedMs = Math.max(0, now - this.lastRefillAt);
      this.lastRefillAt = now;
      if (elapsedMs <= 0) return;
      if (this.tokens < this.capacity) {
        this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 60000) * this.ratePerMinute);
        this._drain();
      }
    }, 250);
    if (this.refillInterval.unref) this.refillInterval.unref();
  }

  _armJobTimeout(job) {
    if (job.timeoutId) clearTimeout(job.timeoutId);
    job.timeoutId = setTimeout(() => {
      const index = this.queue.indexOf(job);
      if (index > -1) {
        this.queue.splice(index, 1);
      }
      if (!job.settled) {
        job.settled = true;
        job.reject(new Error(`[RD LIMITER] Request timeout after ${this.requestTimeout}ms (waited in queue: ${Date.now() - job.addedAt}ms)`));
      }
    }, this.requestTimeout);
    if (job.timeoutId.unref) job.timeoutId.unref();
  }

  _isRetryableError(err) {
    const status = err?.response?.status || err?.status;
    if (status && status >= 500 && status < 600) return true;

    const code = err?.code || err?.cause?.code;
    const message = String(err?.message || '').toLowerCase();
    const retryableCodes = new Set([
      'ECONNRESET',
      'ETIMEDOUT',
      'EAI_AGAIN',
      'ENOTFOUND',
      'ECONNABORTED',
      'EPIPE',
      'UND_ERR_CONNECT_TIMEOUT'
    ]);

    if (code && retryableCodes.has(code)) return true;
    if (message.includes('socket hang up')) return true;
    return false;
  }

  isRateLimitAborted() {
    return this.rateLimitAbort;
  }

  resetRateLimitAbort() {
    this.consecutive429s = 0;
    this.rateLimitAbort = false;
  }

  async schedule(task, label = 'rd-call') {
    return new Promise((resolve, reject) => {
      // Check queue size to prevent memory issues
      if (this.queue.length >= this.maxQueueSize) {
        reject(new Error(`[RD LIMITER] Queue is full (${this.queue.length}/${this.maxQueueSize}), rejecting request`));
        return;
      }

      const job = { task, resolve, reject, label, tries: 0, addedAt: Date.now(), settled: false };

      // Set a timeout for this specific job
      this._armJobTimeout(job);
      this.queue.push(job);

      // Add a small delay to help prevent burst requests
      setTimeout(() => this._drain(), 1);
    });
  }

  _drain() {
    while (this.tokens > 0 && this.running < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift();

      // Clear the timeout since we're processing it now
      if (job.timeoutId) {
        clearTimeout(job.timeoutId);
        job.timeoutId = null;
      }

      this.tokens -= 1;
      this.running += 1;

      Promise.resolve()
        .then(() => job.task())
        .then(result => {
          this.running = Math.max(0, this.running - 1);
          this.consecutive429s = 0; // Reset on success
          if (!job.settled) {
            job.settled = true;
            job.resolve(result);
          }
          this._drain();
        })
        .catch(err => {
          const status = err?.response?.status || err?.status;
          // Release the concurrency slot for every exit path. The old 429 retry branch
          // re-queued the job without decrementing `running`, permanently leaking a slot
          // per retry until the limiter deadlocked at concurrency=10.
          this.running = Math.max(0, this.running - 1);

          if (job.settled) {
            this._drain();
            return;
          }

          const requeueAfter = (delayMs) => {
            const timer = setTimeout(() => {
              if (job.settled) return;
              this.queue.unshift(job);
              this._armJobTimeout(job);
              this._drain();
            }, delayMs);
            if (timer.unref) timer.unref();
          };

          // Track consecutive 429s and abort after 2
          if (status === 429) {
            this.consecutive429s += 1;
            console.log(`[RD LIMITER] Rate limited (429), consecutive count: ${this.consecutive429s}`);

            if (this.consecutive429s >= 2) {
              this.rateLimitAbort = true;
              console.error(`[RD LIMITER] 2 consecutive 429 errors detected - aborting cache check`);
              job.settled = true;
              job.reject(err);
              this._drain();
              return;
            }

            // Retry with a small delay to be more respectful of rate limits
            if (job.tries < this.maxRetries) {
              job.tries += 1;
              const delay = Math.min(1000 * job.tries, 5000); // Increasing delay: 1s, 2s, 3s... max 5s
              console.log(`[RD LIMITER] Retrying after ${delay}ms (${job.tries}/${this.maxRetries})...`);
              requeueAfter(delay);
              return;
            }

            // Max retries exceeded
            console.error(`[RD LIMITER] Rate limit exhausted after ${job.tries} retries, giving up on request`);
          }

          if (this._isRetryableError(err) && job.tries < this.maxRetries) {
            job.tries += 1;
            const delay = Math.min(1000 * job.tries, 5000);
            console.log(`[RD LIMITER] Retrying transient error after ${delay}ms (${job.tries}/${this.maxRetries})...`);
            requeueAfter(delay);
            return;
          }

          job.settled = true;
          job.reject(err);
          this._drain();
        });
    }
  }

  shutdown() {
    clearInterval(this.refillInterval);
  }
}

// Manager to create per-API-key rate limiters for user isolation
class RdRateLimiterManager {
  constructor() {
    this.limiters = new Map(); // Map of apiKey -> RdRateLimiter
    this.cleanupInterval = setInterval(() => this._cleanup(), 300000); // Cleanup every 5 minutes
    this.limiterMaxAge = 600000; // Remove limiters unused for 10 minutes
  }

  getLimiter(apiKey) {
    if (!apiKey) {
      throw new Error('[RD LIMITER] API key is required for rate limiting');
    }

    // Use a hash of the API key to avoid storing full keys in memory
    const keyHash = this._hashKey(apiKey);

    if (!this.limiters.has(keyHash)) {
      console.log(`[RD LIMITER] Creating new rate limiter for user (hash: ${keyHash.substring(0, 8)}...)`);
      const limiter = new RdRateLimiter({
        ratePerMinute: parseInt(process.env.RD_RATE_PER_MINUTE || '250', 10),
        concurrency: parseInt(process.env.RD_CONCURRENCY || '50', 10),
        maxRetries: parseInt(process.env.RD_MAX_RETRIES || '5', 10),
        maxQueueSize: parseInt(process.env.RD_MAX_QUEUE_SIZE || '500', 10)
      });
      this.limiters.set(keyHash, {
        limiter,
        lastUsed: Date.now()
      });
    } else {
      // Update last used timestamp
      this.limiters.get(keyHash).lastUsed = Date.now();
    }

    return this.limiters.get(keyHash).limiter;
  }

  _hashKey(apiKey) {
    // Simple hash function for API key
    let hash = 0;
    for (let i = 0; i < apiKey.length; i++) {
      const char = apiKey.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32bit integer
    }
    return hash.toString(36);
  }

  _cleanup() {
    const now = Date.now();
    const toRemove = [];

    for (const [keyHash, data] of this.limiters.entries()) {
      if (now - data.lastUsed > this.limiterMaxAge) {
        toRemove.push(keyHash);
        data.limiter.shutdown();
      }
    }

    if (toRemove.length > 0) {
      console.log(`[RD LIMITER] Cleaning up ${toRemove.length} unused rate limiters`);
      toRemove.forEach(keyHash => this.limiters.delete(keyHash));
    }
  }

  shutdown() {
    clearInterval(this.cleanupInterval);
    for (const data of this.limiters.values()) {
      data.limiter.shutdown();
    }
    this.limiters.clear();
  }

  getStats() {
    return {
      activeLimiters: this.limiters.size,
      limiters: Array.from(this.limiters.entries()).map(([keyHash, data]) => ({
        keyHash: keyHash.substring(0, 8) + '...',
        queueLength: data.limiter.queue.length,
        running: data.limiter.running,
        tokens: data.limiter.tokens,
        lastUsed: new Date(data.lastUsed).toISOString()
      }))
    };
  }
}

const manager = new RdRateLimiterManager();

// Export manager with backward-compatible interface
export default {
  schedule: (task, label, apiKey) => {
    if (!apiKey) {
      throw new Error('[RD LIMITER] API key is required. Update your code to pass apiKey as third parameter.');
    }
    const limiter = manager.getLimiter(apiKey);
    return limiter.schedule(task, label);
  },
  getLimiter: (apiKey) => manager.getLimiter(apiKey),
  getStats: () => manager.getStats(),
  shutdown: () => manager.shutdown()
};
