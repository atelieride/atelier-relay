// One Offer per pairing lookup (protocol §2, §4.1): which room the lookup resolves to, and until
// when. The room that made the offer is the authority on it; this object is only the index a
// device's /v1/pair/{lookup} goes through. Its storage is emptied as soon as the offer expires
// or is withdrawn.
import { DurableObject } from "cloudflare:workers";
import { clock } from "./clock";

interface OfferRecord {
  roomId: string;
  expiresAt: number;
}

const KEY = "offer";

export class Offer extends DurableObject<Cloudflare.Env> {
  /**
   * Points the lookup at `roomId` until `expiresAt`. Refused (false) while another room holds a
   * live offer for it: the first room keeps it, so nobody can take over a code shown on a screen.
   */
  async claim(roomId: string, expiresAt: number): Promise<boolean> {
    const current = this.live();
    if (current && current.roomId !== roomId) return false;
    this.ctx.storage.kv.put<OfferRecord>(KEY, { roomId, expiresAt });
    await this.ctx.storage.setAlarm(expiresAt);
    return true;
  }

  /** Removes the offer, if `roomId` is the room holding it. */
  async release(roomId: string): Promise<void> {
    const current = this.ctx.storage.kv.get<OfferRecord>(KEY);
    if (current?.roomId === roomId) await this.clear();
  }

  /** The room a live offer points to, or null. A lookup nobody offered costs no storage write. */
  async resolve(): Promise<string | null> {
    const stored = this.ctx.storage.kv.get<OfferRecord>(KEY);
    if (!stored) return null;
    if (stored.expiresAt > clock.now()) return stored.roomId;
    await this.clear();
    return null;
  }

  override async alarm(): Promise<void> {
    const current = this.live();
    if (current) await this.ctx.storage.setAlarm(current.expiresAt);
    else await this.clear();
  }

  private live(): OfferRecord | null {
    const current = this.ctx.storage.kv.get<OfferRecord>(KEY);
    return current && current.expiresAt > clock.now() ? current : null;
  }

  private async clear(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
