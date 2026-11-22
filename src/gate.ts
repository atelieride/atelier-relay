// One UpgradeGate per client address: a token bucket for new WebSocket upgrades (protocol §4.3).
// It lives in memory only: once idle long enough to be evicted, its bucket would be full again
// anyway, so nothing about clients is ever stored.
import { DurableObject } from "cloudflare:workers";
import { clock } from "./clock";
import { UPGRADE_BURST, UPGRADE_REFILL_PER_S } from "./limits";

export class UpgradeGate extends DurableObject<Cloudflare.Env> {
  private tokens = UPGRADE_BURST;
  private updatedAt = clock.now();

  /** Takes one upgrade from the bucket; false when it is empty. */
  take(): boolean {
    const now = clock.now();
    const refill = (Math.max(0, now - this.updatedAt) / 1000) * UPGRADE_REFILL_PER_S;
    this.tokens = Math.min(UPGRADE_BURST, this.tokens + refill);
    this.updatedAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
