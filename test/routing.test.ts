import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, randomId } from "./support";

const upgrade = { headers: { Upgrade: "websocket" } };

describe("routing", () => {
  it("answers 404 for paths the relay does not serve", async () => {
    for (const path of ["/", "/v1", "/v2/health", "/v1/health/x", "/v1/rooms/" + randomId()]) {
      const res = await exports.default.fetch(BASE + path, upgrade);
      expect(res.status, path).toBe(404);
      expect(res.webSocket, path).toBeNull();
    }
  });

  it("answers 400 when a path parameter is not a 43-char base64url string", async () => {
    const id = randomId();
    const bad = [
      "",
      "abc",
      id.slice(0, 42),
      id + "A",
      id.slice(0, 42) + "=",
      id.slice(0, 42) + "+",
      id.slice(0, 41) + "/A",
      // 43 chars, but the last one carries non-zero padding bits: not the encoding of any 32 bytes.
      id.slice(0, 42) + "B",
      id + "/extra",
      encodeURIComponent("é").padEnd(43, "A"),
    ];
    for (const role of ["host", "device", "pair"]) {
      for (const param of bad) {
        const res = await exports.default.fetch(`${BASE}/v1/${role}/${param}`, upgrade);
        expect(res.status, `${role}/${param}`).toBe(400);
        expect(res.webSocket).toBeNull();
      }
    }
  });

  it("answers 405 to methods other than GET on WebSocket endpoints", async () => {
    // workerd turns any request carrying "Upgrade: websocket" into a GET, so the method is checked
    // on a plain request.
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await exports.default.fetch(`${BASE}/v1/device/${randomId()}`, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
    }
  });

  it("answers 426 to a request on a WebSocket endpoint that is not an upgrade", async () => {
    for (const role of ["host", "device", "pair"]) {
      const res = await exports.default.fetch(`${BASE}/v1/${role}/${randomId()}`);
      expect(res.status, role).toBe(426);
      expect(res.headers.get("upgrade")).toBe("websocket");
    }
  });

  it("answers 405 to methods other than GET or HEAD on the health check", async () => {
    const res = await exports.default.fetch(`${BASE}/v1/health`, { method: "POST" });
    expect(res.status).toBe(405);
  });
});
