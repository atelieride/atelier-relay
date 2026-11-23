// Project types for the Workers runtime: the bindings in wrangler.jsonc and the main module's exports.
declare namespace Cloudflare {
  interface Env {
    ROOMS: DurableObjectNamespace<import("./room").Room>;
    OFFERS: DurableObjectNamespace<import("./offer").Offer>;
    GATES: DurableObjectNamespace<import("./gate").UpgradeGate>;
    /** The APNs authentication key (.p8, PEM), its key id and the team id: secrets, absent until configured. */
    APNS_KEY_P8?: string;
    APNS_KEY_ID?: string;
    APNS_TEAM_ID?: string;
    /** The iOS app's bundle id, the topic of every notification (a plain var in wrangler.jsonc). */
    APNS_TOPIC?: string;
  }
  interface GlobalProps {
    mainModule: typeof import("./index");
    durableNamespaces: "Room" | "Offer" | "UpgradeGate";
  }
}
