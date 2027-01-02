import { WorkerEntrypoint } from "cloudflare:workers";
import {
  type CrewBoostKind,
  CrewBoostKindSchema,
} from "@openfront/engine-api/Schemas";
import app from "crew-page-app";
import hostControl from "crew-page-host-control";
import watch from "crew-page-watch";
import type { CrewRoom } from "./room";
export { CrewRoom } from "./room";

export interface Env {
  ASSETS: Fetcher;
  // Danny's website, for the Twitch sign-in people already have there.
  SITE: Fetcher;
  ROOM: DurableObjectNamespace<CrewRoom>;
  // Where the game sits: https://dannyisstuckonline.com and /crew-conquest/play
  CREW_ORIGIN: string;
  CREW_BASE: string;
}

// Help viewers bought with BooBucks. A named entrypoint has no web address:
// only a Worker that names it in a service binding, Danny's website, can call
// it. The website has already checked who is asking and taken the BooBucks.
//   GET  /seat?subject=<twitch id>      this person's place in the live round
//   POST /boost {id, gameId, subject, kind}   {ok}
//   GET  /outcome?id=<purchase id>      {known, done: true | false | null}
// And, for the badges there, how a finished round went:
//   GET  /result?game=<round id>        the round, or null
export class Boosts extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const room = this.env.ROOM.get(this.env.ROOM.idFromName("danny"));
    if (url.pathname === "/seat")
      return Response.json(
        await room.boostSeat(url.searchParams.get("subject") ?? ""),
      );
    if (url.pathname === "/outcome")
      return Response.json(
        await room.boostOutcome(url.searchParams.get("id") ?? ""),
      );
    if (url.pathname === "/result")
      return Response.json(
        await room.result(url.searchParams.get("game") ?? ""),
      );
    if (url.pathname !== "/boost" || request.method !== "POST")
      return new Response("Not found", { status: 404 });
    const { id, gameId, subject, kind } = (await request.json()) as Record<
      string,
      string
    >;
    if (
      ![id, gameId, subject].every((v) => typeof v === "string" && v) ||
      !CrewBoostKindSchema.safeParse(kind).success
    )
      return new Response("Bad request", { status: 400 });
    const ok = await room.boost({
      id,
      gameId,
      subject,
      kind: kind as CrewBoostKind,
    });
    return Response.json({ ok });
  }
}

// Only pages inside the game can be returned to after sign-in.
function safeReturn(value: string | null, base: string): string {
  if (!value || value.length > 250 || value.includes("\\")) return base + "/";
  const url = new URL(value, "https://crew.invalid");
  const inside =
    url.origin === "https://crew.invalid" &&
    url.pathname.startsWith(base + "/");
  if (!inside) return "/crew-conquest";
  const path = url.pathname.slice(base.length);
  if (path === "/host-control") return base + path;
  if (
    path === "/" &&
    /^\?crewAction=solo(?:&level=(?:easy|medium|hard|impossible))?$/.test(
      url.search,
    )
  )
    return base + "/" + url.search;
  if (/^\/(?:w0\/)?game\/[A-Za-z0-9]{8,10}$/.test(path))
    return base + path + "?lobby";
  return "/crew-conquest";
}
const go = (location: string) =>
  new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const base = env.CREW_BASE;
    if (!url.pathname.startsWith(base + "/"))
      return new Response("Not found", { status: 404 });
    const path = url.pathname.slice(base.length);
    const live =
      request.headers.get("Upgrade")?.toLowerCase() === "websocket" ||
      path.startsWith("/crew-api/") ||
      /^\/(?:w0\/)?api\//.test(path);
    if (live) {
      const inner = new URL(path + url.search, "https://room");
      const room = env.ROOM.get(env.ROOM.idFromName("danny"));
      return room.fetch(new Request(inner, request));
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Method not allowed", { status: 405 });
    if (path === "/auth/login")
      return go(
        "/api/polls/twitch/start?return_to=" +
          encodeURIComponent(
            safeReturn(url.searchParams.get("returnTo"), base),
          ),
      );
    // The old front page. The website has its own page for that now.
    if (path === "/crew.html" || (path === "/" && !url.search))
      return go("/crew-conquest");
    const page =
      path === "/watch/current"
        ? watch
        : path === "/host-control"
          ? hostControl
          : path === "/" ||
              path === "/streamer-mode" ||
              /^\/(?:w0\/)?game\/[A-Za-z0-9]{8,10}$/.test(path)
            ? app
            : null;
    if (!page) return new Response("Not found", { status: 404 });
    // Switched off on the website, or open to Danny only: everybody else goes
    // to the game's page there, which says so. The stream view signs nobody in.
    if (page !== watch && !url.searchParams.has("obs")) {
      const cookie = request.headers.get("Cookie") ?? "";
      const answer = await env.SITE.fetch(
        new Request(new URL("/api/game-identity", env.CREW_ORIGIN), {
          headers: { Cookie: cookie },
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
        }),
      ).catch(() => null);
      const seen = answer?.ok
        ? ((await answer.json()) as { open?: boolean })
        : null;
      if (seen?.open !== true) return go("/crew-conquest");
    }
    const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
    headers.set("Cache-Control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Robots-Tag", "noindex");
    headers.set("Referrer-Policy", "same-origin");
    // The match view is framed by the website's own stream page, never by
    // anybody else's.
    headers.set("Content-Security-Policy", "frame-ancestors 'self'");
    return new Response(request.method === "HEAD" ? null : page, { headers });
  },
};
