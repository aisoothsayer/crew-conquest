import { GameMapSize, GameMapType } from "@openfront/engine-api/game/GameTypes";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  crewRoundResult,
  SMALL_FROM_TURN,
  smallestCountry,
} from "../../src/server/CrewRoundResult";
import { makeClient, makeGame, mockWsOf } from "../util/GameServerHarness";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("CREW_TWITCH_ONLY", "true");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const people = ["d", "a", "b", "c"].map((clientID, i) => ({
  clientID,
  twitchId: String(i + 1),
  host: clientID === "d",
}));
const base = {
  gameId: "ROOM12345:1",
  map: "Crew Ship",
  mode: "active" as const,
  players: people,
  wasSmallest: new Set<string>(),
  here: () => true,
};
const of = (r: ReturnType<typeof crewRoundResult>, id: string) =>
  r?.players.find((p) => p.twitchId === id);

test("everybody is placed against Danny", () => {
  const r = crewRoundResult({
    ...base,
    winner: ["player", "a"],
    wasSmallest: new Set(["a", "b"]),
    stats: {
      a: { finalTiles: 900n },
      d: { finalTiles: 50n },
      b: { finalTiles: 80n },
      c: { finalTiles: 0n, deathPosition: 4 },
    },
  });
  expect(of(r, "2")).toEqual({
    twitchId: "2",
    won: true,
    beatHost: true,
    tiny: true,
  });
  expect(of(r, "3")).toMatchObject({ won: false, beatHost: true, tiny: false });
  expect(of(r, "4")).toMatchObject({ won: false, beatHost: false });
  expect(of(r, "1")).toMatchObject({ won: false, beatHost: false });
});

test("beaten after Danny is ahead of Danny", () => {
  const r = crewRoundResult({
    ...base,
    winner: ["nation", "Ohio"],
    stats: {
      d: { deathPosition: 5 },
      a: { deathPosition: 3 },
      b: { deathPosition: 6 },
    },
  });
  expect(of(r, "2")?.beatHost).toBe(true);
  expect(of(r, "3")?.beatHost).toBe(false);
  expect(r?.players.some((p) => p.won)).toBe(false);
});

test("walking out is not playing to the end, and beats nobody", () => {
  const gone = (who: string) =>
    crewRoundResult({
      ...base,
      winner: ["player", "a"],
      stats: { b: { finalTiles: 9n } },
      here: (id) => id !== who,
    });
  expect(of(gone("b"), "3")).toBeUndefined();
  expect(of(gone("d"), "2")?.beatHost).toBe(false);
});

test("chat against Danny: the whole winning team, and only then", () => {
  const play = (winner: ["team", string, ...string[]]) =>
    crewRoundResult({ ...base, mode: "versus", winner, stats: {} });
  expect(of(play(["team", "Blue", "a", "b", "c"]), "4")).toMatchObject({
    won: true,
    beatHost: true,
  });
  expect(of(play(["team", "Red", "d"]), "4")).toMatchObject({
    won: false,
    beatHost: false,
  });
});

test("no winner, no result", () => {
  expect(crewRoundResult({ ...base, winner: undefined, stats: {} })).toBeNull();
});

test("the smallest needs three countries, a clear last place and some time", () => {
  const at = (tiles: number[], turn = SMALL_FROM_TURN) =>
    smallestCountry({
      turn,
      players: tiles.map((tilesOwned, i) => ({
        clientID: "abcd"[i],
        tilesOwned,
        troops: 1,
        gold: "0",
        isAlive: tilesOwned > 0,
        team: null,
        killedBy: null,
        deathPosition: null,
      })),
    });
  expect(at([9, 3, 5])).toBe("b");
  expect(at([9, 3, 5], SMALL_FROM_TURN - 1)).toBeNull();
  expect(at([9, 3, 3])).toBeNull();
  expect(at([9, 3, 0])).toBeNull();
});

async function round(crewRoundOver: (r: unknown) => void) {
  const game = makeGame({
    creatorPersistentID: "p1",
    deps: { crewRoundOver },
    config: {
      crewMode: "viewer-bots",
      gameMap: GameMapType.CrewShip,
      gameMapSize: GameMapSize.Compact,
    },
  });
  const clients = [1, 2, 3].map((n) => {
    const c = makeClient({ persistentID: `p${n}`, ip: `10.0.0.${n}` });
    c.twitch = { id: `${n}`, login: `v${n}`, displayName: `V${n}`, avatar: "" };
    game.joinClient(c);
    c.botSpawn = { x: 130 + n * 40, y: 140 };
    return c;
  });
  game.handleIntent(
    { type: "toggle_game_start_timer" },
    {
      clientID: clients[0].clientID,
      isLobbyCreator: true,
      isAdmin: false,
      isAdminBot: false,
    },
  );
  await vi.advanceTimersByTimeAsync(10);
  game.prestart();
  game.start();
  const send = async (i: number, message: object) => {
    await mockWsOf(clients[i]).emit(message as never);
    await vi.advanceTimersByTimeAsync(1);
  };
  return { game, clients, send };
}

test("a round is told once, when most players agree who won", async () => {
  const over = vi.fn();
  const { game, clients, send } = await round(over);
  const [a, b, c] = clients.map((x) => x.clientID);
  const stats = {
    turn: SMALL_FROM_TURN,
    players: [a, b, c].map((clientID, i) => ({
      clientID,
      tilesOwned: [50, 5, 40][i],
      troops: 1,
      gold: "0",
      isAlive: true,
      team: null,
      killedBy: null,
      deathPosition: null,
    })),
  };
  await send(0, { type: "live_stats", stats });
  await send(1, { type: "live_stats", stats });
  const win = { type: "winner", winner: ["player", b], allPlayersStats: {} };
  await send(0, win);
  expect(over).not.toHaveBeenCalled();
  await send(1, win);
  await send(2, win);
  await game.end();
  expect(over).toHaveBeenCalledExactlyOnceWith({
    gameId: `${game.id}:${game.createdAt}`,
    map: GameMapType.CrewShip,
    mode: "viewer-bots",
    players: [
      { twitchId: "1", won: false, beatHost: false, tiny: false },
      { twitchId: "2", won: true, beatHost: true, tiny: true },
      { twitchId: "3", won: false, beatHost: false, tiny: false },
    ],
  });
});

test("a round Danny stops early is not told", async () => {
  const over = vi.fn();
  const { game } = await round(over);
  await game.end(true);
  expect(over).not.toHaveBeenCalled();
});
