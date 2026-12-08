/** Bounded independent peer retry lanes. Direct sends still use their
 * existing per-frame single-flight; this only schedules queued recovery. */
export class PeerOutboxDrain {
  private readonly flights = new Map<string, Promise<void>>();
  constructor(private readonly limit = 3) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 8)
      throw new Error("Invalid peer drain limit");
  }
  run(peer: string, work: () => Promise<void>, active: () => boolean): Promise<void> {
    if (!active()) return Promise.resolve();
    const existing = this.flights.get(peer);
    if (existing) return existing;
    // Leave durable records for the next poll rather than create an
    // unbounded RAM queue of reconnect requests.
    if (this.flights.size >= this.limit) return Promise.resolve();
    const flight = Promise.resolve().then(async () => { if (active()) await work(); });
    this.flights.set(peer, flight);
    const finish = () => {
      if (this.flights.get(peer) === flight) this.flights.delete(peer);
    };
    void flight.then(finish, finish);
    return flight;
  }
  get activeFlights(): Promise<void>[] { return [...this.flights.values()]; }
  async drain(
    peers: readonly string[],
    work: (peer: string) => Promise<void>,
    active: () => boolean,
    onError: () => void,
  ): Promise<void> {
    // Reconnects may already occupy all lanes. The bounded poll workers
    // wait for capacity instead of silently skipping every due peer.
    // Direct run() retains its non-queuing behavior for reconnect storms.
    const unique = [...new Set(peers)];
    let next = 0;
    // A peer already being drained must not occupy a second worker slot.
    // Track its settlement separately while free workers process other peers.
    const joined = new Set<Promise<void>>();
    const join = (flight:Promise<void>)=>{
      joined.add(flight.then(()=>undefined,()=>{if(active())onError();}));
    };
    const worker = async () => {
      while (active() && next < unique.length) {
        const peer = unique[next++];
        try {
          while (active()) {
            const existing = this.flights.get(peer);
            if (existing) { join(existing); break; }
            if (this.flights.size < this.limit) {
              await this.run(peer, () => work(peer), active);
              break;
            }
            // Settlement (including rejection) frees a lane. Recheck both
            // admission and capacity before starting any new peer work.
            await Promise.race(this.activeFlights.map(task =>
              task.then(() => undefined, () => undefined)));
          }
        } catch { onError(); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.limit, unique.length) }, worker));
    await Promise.all(joined);
  }
}
