// Project types for the Workers runtime: the bindings in wrangler.jsonc and the main module's exports.
declare namespace Cloudflare {
  interface Env {
    ROOMS: DurableObjectNamespace<import("./room").Room>;
    OFFERS: DurableObjectNamespace<import("./offer").Offer>;
    GATES: DurableObjectNamespace<import("./gate").UpgradeGate>;
  }
  interface GlobalProps {
    mainModule: typeof import("./index");
    durableNamespaces: "Room" | "Offer" | "UpgradeGate";
  }
}
