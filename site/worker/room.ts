import { DurableObject } from "cloudflare:workers";
import { randomBytes } from "node:crypto";
import { Difficulty, GameMapType } from "@openfront/engine-api/game/GameTypes";
import {
  type CrewBoostKind,
  ID,
  UsernameSchema,
} from "@openfront/engine-api/Schemas";
import { TokenPayloadSchema } from "@openfront/shared/ApiSchemas";
import { CloseCode, CloseReason } from "@openfront/shared/CloseCodes";
import { generateID } from "@openfront/shared/SharedUtil";
import type { ClientMessage } from "@openfront/shared/WireSchemas";
import {
  CreateGameInputSchema,
  isPrivateGameInput,
} from "@openfront/shared/WorkerSchemas";
import {
  decodeClientMessage,
  encodeLobbyMessage,
  encodeServerMessage,
} from "@openfront/shared/ZbinWire";
import { Client } from "../../game/src/server/Client";
import type { CrewRoundResult } from "../../game/src/server/CrewRoundResult";
import { GameManager } from "../../game/src/server/GameManager";
import { rejoinOrClose } from "../../game/src/server/Rejoin";
import { ServerEnv } from "../../game/src/server/ServerEnv";
import type { Env } from "./index";
import { type CrewUser, parseUser, subjectFor, Tickets } from "./identity";
import { logger } from "./logger";
import GameSocket from "./socket";
import { connectMapFiles } from "./terrain";

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_SOCKETS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOM = /^[A-Za-z0-9]{8,10}$/;

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name)
      return part.slice(at + 1).trim();
  }
  return null;
}

const STAY_UP_MS = 20_000;
// A room nobody has been in for this long is a forgotten one.
const EMPTY_ROOM_MS = 60 * 60_000;
// A finished round the website has not picked up yet is offered again this
// often, for this long.
const RESULT_AGAIN_MS = 60_000;
const RESULT_KEEP_MS = 60 * 60_000;
const RESULT = "result:";

// All of Danny's rooms live in this one object. It does what the old game
// server did: keep every player's connection open and pass moves along. The
// match itself is worked out in each player's browser.
export class CrewRoom extends DurableObject<Env> {
  private readonly games = new GameManager(
    logger as never,
    undefined,
    undefined,
    (gameId) => this.askBoosts(gameId),
    (result) => void this.roundOver(result),
  );
  // Rounds that are over and that the website has not written down yet. Also
  // on disk: this object may be gone before the website answers.
  private readonly results = new Map<
    string,
    { result: CrewRoundResult; at: number }
  >();
  private offered = 0;
  // Help bought with BooBucks, by the website's own id for the purchase.
  private readonly boosts = new Map<
    string,
    { done: boolean | null; result: Promise<boolean> }
  >();
  private readonly tickets: Tickets;
  private readonly identities = new Map<
    string,
    { until: number; user: Promise<CrewUser | null> }
  >();
  private readonly commands = new Map<
    string,
    { fingerprint: string; result: Promise<unknown> }
  >();
  private serial: Promise<unknown> = Promise.resolve();
  private sockets = 0;
  private awake = false;
  private lastSeen = Date.now();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A new secret each time the object starts. Rooms do not outlive it, so
    // no old ticket should either.
    this.tickets = new Tickets(randomBytes(32).toString("hex"));
    connectMapFiles((path) =>
      env.ASSETS.fetch(new URL(env.CREW_BASE + path, env.CREW_ORIGIN)),
    );
    void ctx.blockConcurrencyWhile(async () => {
      try {
        const kept = await ctx.storage.list<{
          result: CrewRoundResult;
          at: number;
        }>({ prefix: RESULT });
        for (const entry of kept.values())
          this.results.set(entry.result.gameId, entry);
      } catch (error) {
        logger.warn(error);
      }
    });
  }

  // The path arrives without the /crew-conquest/play part.
  async fetch(request: Request): Promise<Response> {
    try {
      return await this.answer(request);
    } finally {
      await this.stayUp();
    }
  }

  // A room lives only in memory, and Cloudflare drops an object that nobody
  // is connected to after about a minute. A lobby Danny just opened is exactly
  // that, so while there is a room an alarm keeps the object up.
  private async stayUp() {
    const room = this.games.currentCrewRoom();
    if (this.awake || (!room && this.results.size === 0)) return;
    this.awake = true;
    await this.ctx.storage.setAlarm(
      Date.now() + (room ? STAY_UP_MS : RESULT_AGAIN_MS),
    );
  }
  async alarm() {
    this.awake = false;
    const room = this.games.currentCrewRoom();
    if (this.sockets > 0) this.lastSeen = Date.now();
    else if (room && Date.now() - this.lastSeen > EMPTY_ROOM_MS)
      await this.games.game(room.gameID)?.end(true);
    if (Date.now() - this.offered >= RESULT_AGAIN_MS) await this.offerResults();
    await this.stayUp();
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/w0(?=\/)/, "");
    try {
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket")
        return this.connect(request, path);
      if (path.startsWith("/crew-api/"))
        return await this.crewApi(request, url, path.slice(9));
      if (path === "/api/create_game" && request.method === "POST")
        return await this.createGame(request, url);
      const info = path.match(/^\/api\/game\/([A-Za-z0-9]{8,10})(\/exists)?$/);
      if (info && request.method === "GET") {
        const game = this.games.game(info[1]);
        if (info[2]) return json({ exists: game !== null });
        return game
          ? json(game.gameInfo())
          : json({ error: "Game not found" }, 404);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof Refused)
        return json({ error: error.message }, error.status);
      logger.error(error);
      return json({ error: "Game service unavailable." }, 500);
    }
  }

  // ---- Who is asking ----

  private user(request: Request): Promise<CrewUser | null> {
    const cookies = request.headers.get("Cookie") ?? "";
    if (!cookies) return Promise.resolve(null);
    const now = Date.now();
    const known = this.identities.get(cookies);
    if (known && known.until > now) return known.user;
    const user = (async () => {
      const response = await this.env.SITE.fetch(
        new Request(new URL("/api/game-identity", this.env.CREW_ORIGIN), {
          headers: { Cookie: cookies },
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
        }),
      );
      if (!response.ok) throw new Refused(503, "Sign-in is unavailable.");
      return parseUser(await response.json());
    })();
    if (this.identities.size >= 500) this.identities.clear();
    this.identities.set(cookies, { until: now + 30_000, user });
    user.catch(() => this.identities.delete(cookies));
    return user;
  }
  private async signedIn(request: Request): Promise<CrewUser> {
    const user = await this.user(request);
    if (!user) throw new Refused(401, "Sign in with Twitch to play.");
    return user;
  }
  private async host(request: Request): Promise<CrewUser> {
    const user = await this.signedIn(request);
    if (!user.canHost) throw new Refused(403, "Only Danny can host this game.");
    return user;
  }
  private bearer(request: Request) {
    const claims = this.tickets.verify(
      request.headers.get("Authorization")?.replace(/^Bearer /, ""),
    );
    if (!claims) throw new Refused(401, "Sign in with Twitch to play.");
    return claims;
  }

  // ---- The game's own web calls ----

  private async crewApi(
    request: Request,
    url: URL,
    path: string,
  ): Promise<Response> {
    const get = request.method === "GET";
    if (get && path === "/session") {
      const user = await this.signedIn(request);
      return json({
        user,
        csrf: this.tickets.csrf(user),
        token: this.tickets.issue(user),
      });
    }
    if (get && path === "/users/@me") {
      const { user, sub } = this.bearer(request);
      return json(this.account(user, sub));
    }
    if (get && path === "/entry-current") return json(this.entry());
    if (get && path === "/observer-current") return json(this.observed());
    if (get && path === "/betting-roster")
      return json({
        schemaVersion: 1,
        kind: "crew",
        observedAt: Date.now(),
        room: this.games.currentCrewBettingRoster(),
      });
    if (get && path === "/observer-session") {
      const match = this.observed();
      if (!match?.live || match.gameID !== url.searchParams.get("gameID"))
        return json({ error: "No live match." }, 404);
      const kept = cookie(request, "crew_observer") ?? "";
      const viewer = /^[A-Za-z0-9_-]{32}$/.test(kept)
        ? kept
        : randomBytes(24).toString("base64url");
      return json(
        { token: this.tickets.issueObserver(match.gameID, viewer) },
        200,
        {
          "Set-Cookie": `crew_observer=${viewer}; HttpOnly; Secure; SameSite=Lax; Path=${this.env.CREW_BASE}/; Max-Age=14400`,
        },
      );
    }
    if (get && path === "/host-control/status")
      return json(this.hostStatus(await this.host(request)));
    if (path === "/host-control/control" && request.method === "POST")
      return json(await this.hostCommand(request));
    return json({ error: "Not found" }, 404);
  }

  private account(user: CrewUser | undefined, subject: string) {
    return {
      user: user
        ? {
            twitch: {
              id: user.twitchId,
              login: user.login,
              displayName: user.name,
              avatar: user.avatar,
            },
          }
        : null,
      player: {
        publicId: subject,
        adfree: true,
        unlimitedRanked: false,
        canCreatePublicLobbies: false,
        username: user?.name ?? "Stream View",
        usernameBase: user?.name ?? "Stream View",
        flares: [],
        friends: [],
        achievements: { singleplayerMap: [] },
        subscription: null,
      },
    };
  }
  private entry() {
    const room = this.games.currentCrewRoom();
    return room ? { ...room, path: `/w0/game/${room.gameID}` } : null;
  }
  private observed() {
    const match = this.games.currentCrewMatch();
    return match ? { ...match, path: `/w0/game/${match.gameID}` } : null;
  }

  // ---- BooBucks help, for the website only (see Boosts in index.ts) ----

  private async askBoosts(gameId: string): Promise<boolean> {
    const response = await this.env.SITE.fetch(
      new Request(
        new URL(
          "/api/crew-conquest/boost-round?game=" + encodeURIComponent(gameId),
          this.env.CREW_ORIGIN,
        ),
        { redirect: "manual", signal: AbortSignal.timeout(2500) },
      ),
    );
    if (!response.ok) return false;
    return ((await response.json()) as { on?: boolean }).on === true;
  }
  // ---- Finished rounds, for the badges on the website ----

  private async roundOver(result: CrewRoundResult) {
    const entry = { result, at: Date.now() };
    this.results.set(result.gameId, entry);
    try {
      await this.ctx.storage.put(RESULT + result.gameId, entry);
      await this.offerResults();
      await this.stayUp();
    } catch (error) {
      logger.warn(error);
    }
  }
  // Only says which round is over. The website then asks for the result itself
  // (see /result in index.ts), so nobody can make one up at that address.
  private async offerResults() {
    this.offered = Date.now();
    for (const [gameId, { at }] of [...this.results]) {
      let done = Date.now() - at > RESULT_KEEP_MS;
      if (!done)
        try {
          const response = await this.env.SITE.fetch(
            new Request(
              new URL(
                "/api/crew-conquest/round-over?game=" +
                  encodeURIComponent(gameId),
                this.env.CREW_ORIGIN,
              ),
              { redirect: "manual", signal: AbortSignal.timeout(8000) },
            ),
          );
          done =
            response.ok &&
            ((await response.json()) as { done?: boolean }).done === true;
        } catch {
          // Tried again from the alarm.
        }
      if (!done) continue;
      this.results.delete(gameId);
      await this.ctx.storage.delete(RESULT + gameId);
    }
  }
  result(gameId: string): CrewRoundResult | null {
    return this.results.get(gameId)?.result ?? null;
  }

  boostSeat(subject: string) {
    const seat = this.games.currentCrewBoostRound()?.crewBoostSeat(subject);
    return seat
      ? {
          gameId: seat.gameId,
          country: seat.clientID,
          open: seat.open,
          paused: seat.paused,
          inRound: seat.clientID !== null,
        }
      : null;
  }
  // One purchase, one try, however often it is asked for.
  async boost(order: {
    id: string;
    gameId: string;
    subject: string;
    kind: CrewBoostKind;
  }): Promise<boolean> {
    const earlier = this.boosts.get(order.id);
    if (earlier) return earlier.result;
    const game = this.games.currentCrewBoostRound();
    const here = game?.crewBoostSeat(order.subject).gameId === order.gameId;
    const entry: { done: boolean | null; result: Promise<boolean> } = {
      done: null,
      result: here
        ? game!.crewBoost(order.subject, order.kind).then((ok) => ok === true)
        : Promise.resolve(false),
    };
    void entry.result.then((ok) => (entry.done = ok));
    this.boosts.set(order.id, entry);
    if (this.boosts.size > 2000)
      this.boosts.delete(this.boosts.keys().next().value!);
    return entry.result;
  }
  // null: still being worked out, or this object never heard of it.
  boostOutcome(id: string): { known: boolean; done: boolean | null } {
    const entry = this.boosts.get(id);
    return { known: entry !== undefined, done: entry?.done ?? null };
  }

  // ---- Danny's controls ----

  private owned(user: CrewUser) {
    const entry = this.games.currentCrewRoom();
    const game = entry ? this.games.game(entry.gameID) : null;
    const { sub } = TokenPayloadSchema.pick({ sub: true }).parse({
      sub: subjectFor(user.twitchId),
    });
    return { owner: sub, game: game?.isCreator(sub) ? game : null };
  }
  private hostStatus(user: CrewUser) {
    const room = this.owned(user).game?.crewControlInfo() ?? null;
    return {
      signedIn: true,
      canHost: true,
      room: room && {
        id: room.id,
        phase: room.phase,
        players: room.players,
        ready: room.ready,
        canStart: room.canStart,
        lobbyUrl: `${this.env.CREW_ORIGIN}${this.env.CREW_BASE}/w0/game/${room.id}?lobby`,
      },
    };
  }
  private async hostCommand(request: Request) {
    const user = await this.host(request);
    if (
      request.headers.get("Origin") !== this.env.CREW_ORIGIN ||
      !this.tickets.csrfMatches(user, request.headers.get("x-csrf-token"))
    )
      throw new Refused(403, "Refresh this page before trying again.");
    const raw = await request.text();
    if (raw.length > 2048) throw new Refused(413, "Command too large.");
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(raw);
    } catch {
      throw new Refused(400, "Invalid JSON.");
    }
    const { action, roomId, mode, requestId } = input ?? {};
    if (
      !UUID.test(String(requestId)) ||
      !["open", "start", "end"].includes(String(action)) ||
      !(roomId === null || ROOM.test(String(roomId))) ||
      !["active", "versus", "viewer-bots"].includes(String(mode))
    )
      throw new Refused(400, "Invalid Crew command.");
    const fingerprint = JSON.stringify([action, roomId, mode]);
    const earlier = this.commands.get(String(requestId));
    if (earlier) {
      if (earlier.fingerprint !== fingerprint)
        throw new Refused(409, "Request ID was reused for something else.");
      return earlier.result;
    }
    const result = this.serial.then(async () => {
      const { owner, game } = this.owned(user);
      if (
        (action !== "open" && (!roomId || game?.id !== roomId)) ||
        (action === "open" && roomId !== null && game?.id !== roomId)
      )
        throw new Refused(409, "Room changed or closed. Refresh its status.");
      if (action === "open" && !game)
        this.open({}, mode as "active" | "versus" | "viewer-bots", owner);
      if (action === "start") {
        const outcome = game!.beginCrewRound(owner);
        if (outcome.status !== 200)
          throw new Refused(
            outcome.status,
            "error" in outcome && outcome.error
              ? String(outcome.error)
              : "The round could not start.",
          );
      }
      if (action === "end") await game!.end(true);
      return this.hostStatus(user);
    });
    this.serial = result.catch(() => {});
    this.commands.set(String(requestId), { fingerprint, result });
    if (this.commands.size > 128)
      this.commands.delete(this.commands.keys().next().value!);
    return result;
  }

  private open(
    config: Record<string, unknown>,
    mode: "active" | "versus" | "viewer-bots" | null,
    owner: string,
  ) {
    // Who is small is part of a badge. The browsers report it every ten
    // seconds; nothing in play depends on it.
    config = { ...config, liveStatsEnabled: true };
    const id = ServerEnv.generateGameIdForWorker(0);
    const game = id
      ? this.games.createGame(
          id,
          mode === null
            ? config
            : {
                ...config,
                gameMap: GameMapType.UnitedStates,
                crewMode: mode === "versus" ? "active" : mode,
                crewVersus: mode === "versus",
                crewPlacementOpen: true,
                anonymizeNames: false,
                crewSharp: true,
                difficulty: Difficulty.Hard,
                ...(mode === "viewer-bots"
                  ? {
                      bots: 0,
                      nations: "disabled" as const,
                    }
                  : {}),
              },
          owner,
        )
      : null;
    if (!game) throw new Refused(503, "Room allocation failed.");
    this.lastSeen = Date.now();
    return game;
  }

  private async createGame(request: Request, url: URL): Promise<Response> {
    const claims = this.bearer(request);
    if (claims.role !== "crew-host")
      throw new Refused(403, "Only Danny can create a match.");
    const { sub } = TokenPayloadSchema.parse(claims);
    const text = await request.text();
    if (text.length > 65536) throw new Refused(413, "Settings too large.");
    let input: unknown = {};
    try {
      if (text) input = JSON.parse(text);
    } catch {
      throw new Refused(400, "Invalid JSON.");
    }
    const parsed = CreateGameInputSchema.safeParse(input);
    if (!parsed.success || !isPrivateGameInput(parsed.data))
      throw new Refused(400, "Those match settings are not allowed.");
    const mode = url.searchParams.get("crewMode");
    if (mode !== null && mode !== "active" && mode !== "viewer-bots")
      throw new Refused(400, "Unknown Crew mode.");
    const answer = (game: { id: string; gameInfo: () => object }) =>
      json({ ...game.gameInfo(), workerIndex: 0, workerPath: "w0" });
    // "Next round" names the finished room so everyone still in it follows.
    const previousId = url.searchParams.get("previous");
    let previous: ReturnType<GameManager["game"]> = null;
    if (previousId !== null) {
      previous = ID.safeParse(previousId).success
        ? this.games.game(previousId)
        : null;
      if (!previous) throw new Refused(404, "Previous game not found");
      if (!previous.isCreator(sub))
        throw new Refused(403, "Only the host can open the next room.");
      const nextId = previous.successorLobby();
      const next = nextId === null ? null : this.games.game(nextId);
      if (next) {
        previous.setSuccessorLobby(next.id);
        return answer(next);
      }
    }
    const game = this.open(
      { ...(parsed.data ?? {}), anonymizeNames: false },
      mode,
      sub,
    );
    previous?.setSuccessorLobby(game.id);
    return answer(game);
  }

  // ---- Connections ----

  private connect(request: Request, path: string): Response {
    if (request.headers.get("Origin") !== this.env.CREW_ORIGIN)
      return json({ error: "Use this website." }, 403);
    const pair = new WebSocketPair();
    const [browser, server] = [pair[0], pair[1]];
    (server as { binaryType?: string }).binaryType = "arraybuffer";
    server.accept();
    if (this.sockets >= MAX_SOCKETS) {
      server.close(CloseCode.TryAgainLater, "The room is full.");
      return new Response(null, { status: 101, webSocket: browser });
    }
    this.sockets++;
    const ws = new GameSocket(server);
    ws.once("close", () => this.sockets--);
    if (path.endsWith("/lobbies")) {
      // The old public room list. Danny's rooms never appear in it.
      ws.send(
        encodeLobbyMessage({
          type: "full",
          serverTime: Date.now(),
          games: {},
          gitCommit: ServerEnv.gitCommit(),
          active: true,
        } as never),
      );
      ws.on("message", () => ws.terminate());
    } else {
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const quiet = setTimeout(() => ws.close(), 30_000);
      ws.once("close", () => clearTimeout(quiet));
      ws.on("message", (message: Buffer) => {
        try {
          if (this.join(ws, message, ip)) clearTimeout(quiet);
        } catch (error) {
          logger.warn(error);
          ws.close(CloseCode.InternalError, CloseReason.InternalError);
        }
      });
    }
    return new Response(null, { status: 101, webSocket: browser });
  }

  // First message on a connection: it has to be a join. Once GameServer takes
  // the player it replaces this listener with its own.
  private join(ws: GameSocket, message: Buffer, ip: string): boolean {
    const refuse = (code: number, reason: string) => {
      ws.close(code, reason);
      return false;
    };
    if (message.length > MAX_FRAME_BYTES)
      return refuse(CloseCode.BadRequest, CloseReason.InvalidMessage);
    let msg: ClientMessage;
    try {
      msg = decodeClientMessage(message, undefined);
    } catch {
      return refuse(CloseCode.BadRequest, CloseReason.InvalidMessage);
    }
    if (msg.type !== "join" && msg.type !== "rejoin") return false;
    if (msg.gitCommit !== ServerEnv.gitCommit()) {
      ws.send(
        encodeServerMessage(
          {
            type: "error",
            error: "version_mismatch",
            gitCommit: ServerEnv.gitCommit(),
          } as never,
          undefined,
        ),
      );
      return refuse(CloseCode.Normal, "Version mismatch");
    }
    const ticket = this.tickets.verify(msg.token);
    if (
      !ticket ||
      (ticket.role === "crew-observer" && ticket.observerGameID !== msg.gameID)
    )
      return refuse(CloseCode.Unauthorized, CloseReason.InvalidToken);
    const claims = TokenPayloadSchema.parse(ticket);
    const persistentId = claims.sub;
    const token = msg.token;
    const watch = setInterval(() => {
      if (!this.tickets.verify(token, true))
        ws.close(CloseCode.Unauthorized, CloseReason.InvalidToken);
    }, 60_000);
    ws.once("close", () => clearInterval(watch));

    if (msg.type === "rejoin") {
      rejoinOrClose(
        this.games,
        logger as never,
        0,
        ws as never,
        persistentId,
        msg.gameID,
        msg.lastTurn,
      );
      return true;
    }
    const user = ticket.user;
    const name = user?.name ?? "Stream View";
    const username = UsernameSchema.safeParse(name).success
      ? name
      : (user?.login ?? "crew");
    if (
      this.games.rejoinClient(ws as never, persistentId, msg.gameID, 0, {
        username,
        clanTag: null,
      })
    )
      return true;
    // Skins and flags are OpenFront's paid extras, so none are passed on.
    const client = new Client(
      generateID(),
      persistentId,
      claims,
      claims.role ?? null,
      [],
      ip,
      username,
      null,
      ws as never,
      {},
      ticket.sub,
      [],
      msg.spectator === true || ticket.role === "crew-observer",
      false,
      msg.platform,
    );
    if (user)
      client.twitch = {
        id: user.twitchId,
        login: user.login,
        displayName: user.name,
        avatar: user.avatar,
      };
    const outcome = this.games.joinClient(client, msg.gameID);
    const refusals: Record<string, [number, string]> = {
      not_found: [CloseCode.GameNotFound, CloseReason.GameNotFound],
      ended: [CloseCode.GameNotFound, CloseReason.GameEnded],
      kicked: [CloseCode.GameClosed, CloseReason.CannotJoin],
      rejected: [CloseCode.LobbyFull, CloseReason.LobbyFull],
      started: [CloseCode.GameStarted, CloseReason.GameStarted],
      not_allowlisted: [CloseCode.Forbidden, CloseReason.NotAllowlisted],
      not_trusted: [CloseCode.Forbidden, CloseReason.NotTrusted],
    };
    if (outcome in refusals) return refuse(...refusals[outcome]);
    return true;
  }
}
