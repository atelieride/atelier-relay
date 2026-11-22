// The relay's front door: validates every request before any Durable Object sees it, then hands
// WebSocket upgrades to the room they belong to.
import { isId } from "./ids";

const ENDPOINT = /^\/v1\/(host|device|pair)\/(.*)$/;

function text(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/v1/health") {
      if (request.method !== "GET" && request.method !== "HEAD") return text("method not allowed", 405, { allow: "GET" });
      return text("ok", 200);
    }

    const match = ENDPOINT.exec(pathname);
    if (!match) return text("not found", 404);
    const param = match[2];
    if (!isId(param)) return text("bad request", 400);
    if (request.method !== "GET") return text("method not allowed", 405, { allow: "GET" });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return text("upgrade required", 426, { upgrade: "websocket" });
    }
    return text("not implemented", 501);
  },
} satisfies ExportedHandler;
