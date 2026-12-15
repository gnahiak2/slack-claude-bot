/**
 * Serialize work per Slack thread: two messages in the same thread never run at
 * the same time. Shared by interactive mentions/DMs and scheduled runs.
 */
export class SerialQueue {
  private readonly chains = new Map<string, Promise<unknown>>();

  enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.catch(() => undefined);
    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return run;
  }
}
