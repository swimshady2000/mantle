import { LruCache, hashString } from '../shared/lru';
import {
  PORT_OFFSCREEN,
  type BgToOffscreen,
  type ClassScores,
  type OffscreenToBg,
  type PerfSnapshot,
  type ScanErrorCode,
  type ScanResult,
} from '../shared/types';
import { Classifier, DecodeFailedError, FetchFailedError } from './classifier';
import { ModelUnavailableError } from './model-loader';
import { CancelledError, QueueFullError, ScanQueue } from './scan-queue';

const CACHE_SIZE = 5000;
const CONCURRENCY = 2;
const MAX_PENDING = 16;
const JOB_TIMEOUT_MS = 8000;

const classifier = new Classifier();
const cache = new LruCache<string, ClassScores>(CACHE_SIZE);
const queue = new ScanQueue<ScanResult>(CONCURRENCY, MAX_PENDING);
const timings: number[] = [];
let inferences = 0;
let errors = 0;
let modelError: string | null = null;

let port: chrome.runtime.Port | null = null;

function post(msg: OffscreenToBg): void {
  try {
    port?.postMessage(msg);
  } catch {
    port = null;
  }
}

function connect(): void {
  port = chrome.runtime.connect({ name: PORT_OFFSCREEN });
  port.onMessage.addListener((m: BgToOffscreen) => void handle(m));
  port.onDisconnect.addListener(() => {
    // The service worker was recycled; reconnect so it can find us again.
    port = null;
    setTimeout(connect, 50);
  });
  post({ t: 'ready', backend: classifier.backend, modelId: classifier.modelId });
}

function errorCode(err: unknown): ScanErrorCode {
  if (err instanceof ModelUnavailableError) return 'model_unavailable';
  if (err instanceof FetchFailedError) return 'fetch_failed';
  if (err instanceof DecodeFailedError) return 'decode_failed';
  if (err instanceof QueueFullError) return 'queue_full';
  if (err instanceof CancelledError) return 'cancelled';
  if (err instanceof DOMException && err.name === 'AbortError') return 'cancelled';
  if (err instanceof DOMException && err.name === 'TimeoutError') return 'timeout';
  return 'inference_failed';
}

function recordTiming(ms: number): void {
  inferences++;
  timings.push(ms);
  if (timings.length > 200) timings.shift();
}

export function perfSnapshot(): PerfSnapshot {
  const sorted = [...timings].sort((a, b) => a - b);
  const avg = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]! : 0;
  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return {
    backend: classifier.backend,
    modelId: classifier.modelId,
    inferences,
    avgMs: Math.round(avg * 10) / 10,
    p95Ms: Math.round(p95 * 10) / 10,
    cacheHits: cache.hits,
    cacheMisses: cache.misses,
    queueDepth: queue.depth,
    inFlight: queue.inFlight,
    heapMb: mem ? Math.round(mem.usedJSHeapSize / 1048576) : null,
    errors,
    modelError,
  };
}

async function scan(m: Extract<BgToOffscreen, { t: 'scan' }>): Promise<ScanResult> {
  const key = m.source.kind === 'url' ? hashString(m.source.url) : null;
  if (key && !m.noCache) {
    const hit = cache.get(key);
    if (hit) return { ok: true, scores: hit, ms: 0, cached: true, backend: classifier.backend };
  }
  try {
    const result = await queue.push(m.jobId, m.priority, async (signal) => {
      const timeout = AbortSignal.timeout(JOB_TIMEOUT_MS);
      const combined = AbortSignal.any([signal, timeout]);
      const t0 = performance.now();
      try {
        const scores = await classifier.classify(m.source, combined);
        const ms = performance.now() - t0;
        recordTiming(ms);
        if (key) cache.set(key, scores);
        return { ok: true, scores, ms, cached: false, backend: classifier.backend } satisfies ScanResult;
      } catch (err) {
        if (timeout.aborted) throw new DOMException('timeout', 'TimeoutError');
        throw err;
      }
    });
    return result;
  } catch (err) {
    const code = errorCode(err);
    if (code !== 'cancelled' && code !== 'queue_full') {
      errors++;
      if (code === 'inference_failed') console.warn('[aegis] scan failed', err);
    }
    return { ok: false, error: code, detail: err instanceof Error ? err.message : String(err) };
  }
}

async function handle(m: BgToOffscreen): Promise<void> {
  switch (m.t) {
    case 'scan': {
      const result = await scan(m);
      post({ t: 'result', jobId: m.jobId, result });
      break;
    }
    case 'cancel':
      queue.cancel(m.jobId);
      break;
    case 'cancelPrefix':
      queue.cancelWhere((id) => id.startsWith(m.prefix));
      break;
    case 'perf':
      post({ t: 'perf', perf: perfSnapshot() });
      break;
  }
}

connect();
// Warm the model so the first image on the page doesn't pay the load cost.
classifier
  .ensureModel()
  .then(() => {
    modelError = null;
    post({ t: 'ready', backend: classifier.backend, modelId: classifier.modelId });
  })
  .catch((err) => {
    modelError = err instanceof Error ? err.message : String(err);
    console.warn('[aegis] model not loaded:', modelError);
  });
