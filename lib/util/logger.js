// Simple logging utility that respects LOG_LEVEL environment variable
// LOG_LEVEL values: 'error', 'warn', 'info', 'debug' (default: 'info')

const LOG_LEVELS = {
  error: 0,
  fatal: 0,  // Alias for error
  warn: 1,
  info: 2,
  log: 2,    // Alias for info
  debug: 3
};

const currentLogLevel = process.env.LOG_LEVEL ? process.env.LOG_LEVEL.toLowerCase() : 'info';
const currentLevel = LOG_LEVELS[currentLogLevel] !== undefined ? LOG_LEVELS[currentLogLevel] : LOG_LEVELS.info;

// Save original console methods before overriding
const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug.bind(console)
};

// Rate-limit repeated identical messages. Failure modes tend to log the same line
// hundreds of times per minute (circuit-breaker skips, proxy ECONNREFUSED retries),
// which floods the json-file driver and buries real signal. Allow a burst per
// identical message per window, then suppress and emit one "repeated N times"
// summary when the window rolls over. Only plain-string first args are limited —
// anything else passes through untouched. LOG_RATE_LIMIT_BURST=0 disables.
const RATE_WINDOW_MS = parseInt(process.env.LOG_RATE_LIMIT_WINDOW_MS || '10000', 10);
const RATE_BURST = parseInt(process.env.LOG_RATE_LIMIT_BURST || '5', 10);
const RATE_MAP_MAX = 2000;
const rateMap = new Map(); // message -> { count, windowStart }

function shouldEmit(emit, args) {
  if (RATE_BURST <= 0 || typeof args[0] !== 'string' || args.length > 1) return true;
  const key = args[0];
  const now = Date.now();
  let rec = rateMap.get(key);
  if (!rec || now - rec.windowStart >= RATE_WINDOW_MS) {
    if (rec && rec.count > RATE_BURST) {
      emit(`${key} [repeated ${rec.count - RATE_BURST} more times in ${Math.round(RATE_WINDOW_MS / 1000)}s]`);
    }
    if (rateMap.size >= RATE_MAP_MAX) rateMap.clear();
    rateMap.set(key, { count: 1, windowStart: now });
    return true;
  }
  rec.count += 1;
  return rec.count <= RATE_BURST;
}

const logger = {
  isLevelEnabled: (level) => currentLevel >= (LOG_LEVELS[level] ?? LOG_LEVELS.info),
  error: (...args) => {
    if (currentLevel >= LOG_LEVELS.error && shouldEmit(originalConsole.error, args)) {
      originalConsole.error(...args);
    }
  },
  fatal: (...args) => {
    if (currentLevel >= LOG_LEVELS.fatal && shouldEmit(originalConsole.error, args)) {
      originalConsole.error(...args);
    }
  },
  warn: (...args) => {
    if (currentLevel >= LOG_LEVELS.warn && shouldEmit(originalConsole.warn, args)) {
      originalConsole.warn(...args);
    }
  },
  info: (...args) => {
    if (currentLevel >= LOG_LEVELS.info && shouldEmit(originalConsole.info, args)) {
      originalConsole.info(...args);
    }
  },
  log: (...args) => {
    if (currentLevel >= LOG_LEVELS.log && shouldEmit(originalConsole.log, args)) {
      originalConsole.log(...args);
    }
  },
  debug: (...args) => {
    if (currentLevel >= LOG_LEVELS.debug && shouldEmit(originalConsole.debug, args)) {
      originalConsole.debug(...args);
    }
  }
};

// For compatibility with existing code that uses console directly
// This can be used to override console globally if needed
export function overrideConsole() {
  console.log = logger.log;
  console.info = logger.info;
  console.warn = logger.warn;
  console.error = logger.error;
  console.debug = logger.debug;
}

export default logger;
