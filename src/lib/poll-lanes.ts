import { waitForTransportTasks } from "./transport-startup";

type Lane = "status" | "inbound" | "outbound" | "media" | "recovery";
type LaneWork = (active: () => boolean) => Promise<void>;

/** Independent bounded single-flight maintenance lanes.
 * Old work never gains permission again after a stop/start cycle. */
export class PollLanes {
  private generation = 0;
  private enabled = false;
  private readonly flights = new Map<Lane, Promise<void>>();
  // Only explicit lifecycle/commit wakes may queue one follow-up per lane.
  // Periodic polling never accumulates work while an operation is busy.
  private readonly pending = new Map<Lane, { generation: number; work: LaneWork }>();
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
    this.pending.clear();
  }
  waitForIdle(timeoutMs = 30_000): Promise<void> {
    return waitForTransportTasks([...this.flights.values()], timeoutMs);
  }
  wake(lane: Lane, work: LaneWork): void {
    if (!this.enabled) return;
    if (this.flights.has(lane)) {
      this.pending.set(lane, { generation: this.generation, work });
      return;
    }
    this.run(lane, work);
  }
  run(lane: Lane, work: LaneWork): void {
    if (!this.enabled || this.flights.has(lane)) return;
    const generation = this.generation;
    const active = () => this.enabled && this.generation === generation;
    const task = Promise.resolve().then(async () => {
      if (active()) await work(active);
    }).catch(() => {
      if (active()) this.report(lane);
    }).finally(() => {
      this.flights.delete(lane);
      const next = this.pending.get(lane);
      this.pending.delete(lane);
      if (this.enabled && next?.generation === this.generation)
        this.run(lane, next.work);
    });
    this.flights.set(lane, task);
  }
}
