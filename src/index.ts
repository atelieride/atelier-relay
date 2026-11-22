// The relay's front door: validates every request before any Durable Object sees it, then hands
// WebSocket upgrades to the room they belong to.
import { isId } from "./ids";

export { Offer } from "./offer";
export { Room } from "./room";

const ENDPOINT = /^\/v1\/(host|device|pair)\/(.*)$/;

function text(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
}

export default {
  async fetch(request: Request, env: Cloudflare.Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/v1/health") {
      if (request.method !== "GET" && request.method !== "HEAD") return text("method not allowed", 405, { allow: "GET" });
      return text("ok", 200);
    }

    const match = ENDPOINT.exec(pathname);
    if (!match) return text("not found", 404);
    const role = match[1] as "host" | "device" | "pair";
    const param = match[2];
    if (!isId(param)) return text("bad request", 400);
    if (request.method !== "GET") return text("method not allowed", 405, { allow: "GET" });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return text("upgrade required", 426, { upgrade: "websocket" });
    }
    let roomId = param;
    if (role === "pair") {
      const found = await env.OFFERS.get(env.OFFERS.idFromName(param)).resolve();
      if (!found) return text("not found", 404);
      roomId = found;
    }

    // The room sees only what it needs: the endpoint and its parameter (the roomId a host
    // authenticates against, or the lookup a pair channel came through).
    const room = env.ROOMS.get(env.ROOMS.idFromName(roomId));
    return room.fetch(new Request(`https://room/${role}/${param}`, request));
  },
} satisfies ExportedHandler<Cloudflare.Env>;
