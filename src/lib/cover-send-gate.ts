/** Single flight across timer, manual calls and stop/start. A stopped
 * generation never regains permission when a new generation starts. */
export class CoverSendGate {
  private epoch = 0;
  private busy = false;
  constructor(private readonly permitted: () => boolean) {}
  stop(): void { this.epoch++; }
  async send(work: (active: () => boolean) => Promise<boolean>): Promise<boolean> {
    if (this.busy || !this.permitted()) return false;
    this.busy = true;
    const epoch = this.epoch;
    const active = () => this.epoch === epoch && this.permitted();
    try {
      if (!active()) return false;
      return await work(active);
    } finally {
      this.busy = false;
    }
  }
}
