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
    let next = 0;
    const worker = async () => {
      while (active() && next < peers.length) {
        const peer = peers[next++];
        try { await this.run(peer, () => work(peer), active); }
        catch { onError(); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.limit, peers.length) }, worker));
  }
}
