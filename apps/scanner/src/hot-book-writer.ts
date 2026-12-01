import type { OrderBookSnapshot } from '@arb/core';

export interface HotBookWriterRepository {
  recordHotOrderbookBatch(books: readonly OrderBookSnapshot[]): void;
}

export interface HotBookWriterOptions {
  repository: HotBookWriterRepository;
  flushIntervalMs?: number;
  retryDelayMs?: number;
  clock?: () => number;
  onError?: (error: unknown) => void;
}

function bookKey(book: OrderBookSnapshot): string {
  return `${book.venueId}\u0000${book.exchangeSymbol}`;
}

/**
 * Coalesces high-frequency WebSocket book updates into periodic SQLite batch
 * writes. The scanner hot path only replaces an in-memory entry; a failed
 * flush keeps the latest snapshot and retries after a bounded delay.
 */
export class HotBookWriter {
  readonly #repository: HotBookWriterRepository;
  readonly #flushIntervalMs: number;
  readonly #retryDelayMs: number;
  readonly #clock: () => number;
  readonly #onError?: (error: unknown) => void;
  readonly #pending = new Map<string, OrderBookSnapshot>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #retryNotBefore = 0;
  #closed = false;

  constructor(options: HotBookWriterOptions) {
    this.#repository = options.repository;
    this.#flushIntervalMs = Math.max(1, options.flushIntervalMs ?? 250);
    this.#retryDelayMs = Math.max(0, options.retryDelayMs ?? 1000);
    this.#clock = options.clock ?? Date.now;
    if (options.onError) this.#onError = options.onError;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  onBook(book: OrderBookSnapshot): void {
    if (this.#closed) return;
    this.#pending.set(bookKey(book), book);
    this.#schedule();
  }

  flush(): boolean {
    if (this.#pending.size === 0) return true;
    const batch = [...this.#pending.entries()];
    try {
      this.#repository.recordHotOrderbookBatch(batch.map(([, book]) => book));
      for (const [key, book] of batch) {
        if (this.#pending.get(key) === book) this.#pending.delete(key);
      }
      this.#retryNotBefore = 0;
      return true;
    } catch (error) {
      this.#retryNotBefore = this.#clock() + this.#retryDelayMs;
      try {
        this.#onError?.(error);
      } catch {
        // Reporting a failed flush must not crash the websocket callback path.
      }
      return false;
    } finally {
      if (this.#pending.size > 0 && !this.#closed) this.#schedule();
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.flush();
  }

  #schedule(): void {
    if (this.#closed || this.#timer) return;
    const retryDelay = Math.max(0, this.#retryNotBefore - this.#clock());
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        if (this.#closed) return;
        if (this.#clock() < this.#retryNotBefore) {
          this.#schedule();
          return;
        }
        this.flush();
      },
      Math.max(this.#flushIntervalMs, retryDelay),
    );
    this.#timer.unref?.();
  }
}
