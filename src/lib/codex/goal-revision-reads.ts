import { GoalRevisionDeferredError } from './goal-revision';

// Limit retained JSON-RPC correlations on one connection, not active Goals.
const MAX_IN_FLIGHT = 16;
type Candidate = { id: string; decide: (admitted: boolean) => void };

/** Coalesce demand, not results: no later observation may borrow a CAS token
 * or add a waiter to an unanswered request. The next sweep supplies fresh
 * demand. Never maintain a backlog that could send after a caller gives up. */
export class GoalRevisionReads {
  private readonly active = new Set<string>();
  private readonly batch: Candidate[] = [];
  private cursor = '';

  async run<T>(id: string, expiresAt: number, request: () => Promise<T>): Promise<T> {
    if (!await this.admit(id)) throw new GoalRevisionDeferredError();
    try {
      if (!(performance.now() < expiresAt)) throw new GoalRevisionDeferredError();
      // Own the slot until the raw request settles (including rejectAll on
      // disconnect), not until an outer Promise.race times out.
      return await request();
    } finally {
      this.active.delete(id);
    }
  }

  private admit(id: string): Promise<boolean> {
    const free = MAX_IN_FLIGHT - this.active.size;
    if (!free || this.active.has(id) || this.batch.some(c => c.id === id)) return Promise.resolve(false);

    // A fixed-order wake sweep would otherwise keep choosing the same prefix.
    // Select only the next free IDs in circular order, keeping at most one
    // microtask's worth of candidates (also bounded by MAX_IN_FLIGHT).
    return new Promise(decide => {
      if (!this.batch.length) queueMicrotask(() => this.flush());
      const index = this.batch.findIndex(c =>
        (id > this.cursor) !== (c.id > this.cursor) ? id > this.cursor : id < c.id);
      this.batch.splice(index < 0 ? this.batch.length : index, 0, { id, decide });
      if (this.batch.length > free) this.batch.pop()!.decide(false);
    });
  }

  private flush(): void {
    for (const { id, decide } of this.batch) {
      this.active.add(id);
      this.cursor = id;
      decide(true);
    }
    this.batch.length = 0;
  }
}
