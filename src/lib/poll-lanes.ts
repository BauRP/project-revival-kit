import { waitForTransportTasks } from "./transport-startup";

/** Independent bounded single-flight maintenance lanes.
 * Old work never gains permission again after a stop/start cycle. */
export class PollLanes {
  private generation = 0;
  private enabled = false;
  private readonly flights = new Map<string, Promise<void>>();
  constructor(private readonly report: (lane: string) => void) {}
  get running(): boolean { return this.enabled; }
  start(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.generation++;
  }
  stop(): void {
    this.enabled = false;
    this.generation++;
  }
  waitForIdle(timeoutMs = 30_000): Promise<void> {
    return waitForTransportTasks([...this.flights.values()], timeoutMs);
  }
  run(lane: "status" | "inbound" | "outbound" | "media", work: (active: () => boolean) => Promise<void>): void {
    if (!this.enabled || this.flights.has(lane)) return;
    const generation = this.generation;
    const active = () => this.enabled && this.generation === generation;
    const task = Promise.resolve().then(async () => {
      if (active()) await work(active);
    }).catch(() => {
      if (active()) this.report(lane);
    }).finally(() => {
      this.flights.delete(lane);
    });
    this.flights.set(lane, task);
  }
}
