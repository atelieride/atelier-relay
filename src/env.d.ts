// Project types for the Workers runtime: the bindings in wrangler.jsonc and the main module's exports.
declare namespace Cloudflare {
  interface Env {}
  interface GlobalProps {
    mainModule: typeof import("./index");
  }
}
