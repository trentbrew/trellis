/**
 * Every tool call replays the op log into a new engine. Left to itself Bun
 * collects the old ones late, and a server held several at once (775 MB on a
 * 16.5k-op repo, about 170 MB when collected after each call; TRL-225).
 */

let pending: Promise<void> | null = null;

/** Collect on the next turn, after the response is out. Calls coalesce. */
export function releaseMemorySoon(): Promise<void> {
  return (pending ??= new Promise<void>((done) => {
    setImmediate(() => {
      pending = null;
      (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true);
      done();
    });
  }));
}
