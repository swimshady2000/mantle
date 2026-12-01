/**
 * Priority queue with bounded depth and a concurrency limit, plus per-job
 * cancellation. Higher `priority` runs first; ties run FIFO.
 */
export interface QueueJob<T> {
  id: string;
  priority: number;
  seq: number;
  run: (signal: AbortSignal) => Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
  controller: AbortController;
}

export class QueueFullError extends Error {}
export class CancelledError extends Error {}

export class ScanQueue<T> {
  private pending: QueueJob<T>[] = [];
  private running = new Map<string, QueueJob<T>>();
  private seq = 0;

  constructor(
    private readonly concurrency: number,
    private readonly maxPending: number,
  ) {}

  get depth(): number {
    return this.pending.length;
  }

  get inFlight(): number {
    return this.running.size;
  }

  push(id: string, priority: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: QueueJob<T> = { id, priority, seq: this.seq++, run, resolve, reject, controller: new AbortController() };
      this.pending.push(job);
      this.pending.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      // Bounded depth: evict the lowest-priority, newest job. The content script
      // keeps it blacked out and re-requests when it comes back into view.
      while (this.pending.length > this.maxPending) {
        const evicted = this.pending.pop();
        evicted?.reject(new QueueFullError(evicted.id));
      }
      this.pump();
    });
  }

  cancel(id: string): boolean {
    const idx = this.pending.findIndex((j) => j.id === id);
    if (idx >= 0) {
      const [job] = this.pending.splice(idx, 1);
      job?.reject(new CancelledError(id));
      return true;
    }
    const running = this.running.get(id);
    if (running) {
      running.controller.abort();
      return true;
    }
    return false;
  }

  cancelWhere(pred: (id: string) => boolean): number {
    let n = 0;
    for (const j of [...this.pending]) if (pred(j.id) && this.cancel(j.id)) n++;
    for (const id of [...this.running.keys()]) if (pred(id) && this.cancel(id)) n++;
    return n;
  }

  private pump(): void {
    while (this.running.size < this.concurrency && this.pending.length > 0) {
      const job = this.pending.shift()!;
      this.running.set(job.id, job);
      job
        .run(job.controller.signal)
        .then(job.resolve, job.reject)
        .finally(() => {
          this.running.delete(job.id);
          this.pump();
        });
    }
  }
}

/** Single-flight mutex: ORT sessions must not run concurrently. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
