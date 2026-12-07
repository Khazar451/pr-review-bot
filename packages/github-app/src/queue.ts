export interface QueueStats {
  pending: number;
  active: number;
  completed: number;
  failed: number;
  seenDeliveries: number;
}

export interface WebhookJobQueueOptions {
  maxConcurrency?: number;
  maxSeenDeliveries?: number;
  onError?: (deliveryId: string, error: unknown) => void;
}

/**
 * Bounded in-process async job queue with `x-github-delivery` deduplication
 * so GitHub webhook retries never double-run PR reviews, while acknowledging
 * incoming webhooks within milliseconds (well under GitHub's 10s limit).
 */
export class WebhookJobQueue {
  private readonly maxConcurrency: number;
  private readonly maxSeenDeliveries: number;
  private readonly onError?: (deliveryId: string, error: unknown) => void;

  private readonly seenDeliveries = new Set<string>();
  private readonly pending: Array<{
    deliveryId: string;
    run: () => Promise<void>;
  }> = [];

  private active = 0;
  private completed = 0;
  private failed = 0;
  private drainResolvers: Array<() => void> = [];

  constructor(options: WebhookJobQueueOptions = {}) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
    this.maxSeenDeliveries = Math.max(100, options.maxSeenDeliveries ?? 5000);
    this.onError = options.onError;
  }

  /**
   * Registers a delivery ID and schedules the async job.
   * Returns `false` if this delivery ID was already seen (idempotent dedupe).
   */
  enqueue(deliveryId: string, run: () => Promise<void>): boolean {
    if (this.seenDeliveries.has(deliveryId)) {
      return false;
    }

    if (this.seenDeliveries.size >= this.maxSeenDeliveries) {
      const oldest = this.seenDeliveries.values().next().value;
      if (oldest !== undefined) {
        this.seenDeliveries.delete(oldest);
      }
    }
    this.seenDeliveries.add(deliveryId);

    this.pending.push({ deliveryId, run });
    this.pump();
    return true;
  }

  private pump(): void {
    while (this.active < this.maxConcurrency && this.pending.length > 0) {
      const next = this.pending.shift();
      if (!next) break;
      this.active += 1;

      void (async () => {
        try {
          await next.run();
          this.completed += 1;
        } catch (err) {
          this.failed += 1;
          this.onError?.(next.deliveryId, err);
        } finally {
          this.active -= 1;
          this.pump();
          if (this.active === 0 && this.pending.length === 0) {
            const resolvers = this.drainResolvers.splice(0);
            for (const resolve of resolvers) resolve();
          }
        }
      })();
    }
  }

  async drain(): Promise<void> {
    if (this.active === 0 && this.pending.length === 0) return;
    await new Promise<void>((resolve) => {
      this.drainResolvers.push(resolve);
    });
  }

  getStats(): QueueStats {
    return {
      pending: this.pending.length,
      active: this.active,
      completed: this.completed,
      failed: this.failed,
      seenDeliveries: this.seenDeliveries.size,
    };
  }
}
