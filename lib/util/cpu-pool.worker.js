// Worker-thread side of the CPU pool. Runs the CPU-bound primitives that would
// otherwise block a cluster worker's event loop (fuse.js fuzzy matching today;
// HTML extraction can be added as new ops). Pure data in/out over postMessage.
import { parentPort } from 'worker_threads';
import Fuse from 'fuse.js';

parentPort.on('message', ({ id, op, payload }) => {
  try {
    let result;
    switch (op) {
      case 'fuzzyMatch': {
        const { items, key, opts } = payload;
        const fuse = new Fuse(items, opts);
        result = fuse.search(key).map(r => r.item);
        break;
      }
      default:
        throw new Error(`cpu-pool: unknown op "${op}"`);
    }
    parentPort.postMessage({ id, result });
  } catch (e) {
    parentPort.postMessage({ id, error: e?.message || String(e) });
  }
});
