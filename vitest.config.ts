import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      wrangler: { configPath: "./wrangler.jsonc" },
      // No APNs credentials, whatever .dev.vars holds: tests that need them set a key of their own.
      miniflare: { bindings: { APNS_KEY_P8: "", APNS_KEY_ID: "", APNS_TEAM_ID: "" } },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    // Generous: a busy machine can slow the runtime down a lot, and no test waits on a real timer.
    testTimeout: 60_000,
  },
});
