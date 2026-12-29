import { GameMapSize, GameMapType } from "@openfront/engine-api/game/GameTypes";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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

async function round(answer: () => Promise<boolean>, people = 3) {
  const crewBoosts = vi.fn(answer);
  const game = makeGame({
    creatorPersistentID: "p1",
    deps: { crewBoosts },
    config: {
      crewMode: "viewer-bots",
      gameMap: GameMapType.CrewShip,
      gameMapSize: GameMapSize.Compact,
    },
  });
  const clients = Array.from({ length: people }, (_, i) => {
    const c = makeClient({ persistentID: `p${i + 1}`, ip: `10.0.0.${i + 1}` });
    c.twitch = {
      id: String(i + 1),
      login: `v${i + 1}`,
      displayName: `V${i + 1}`,
      avatar: "",
    };
    game.joinClient(c);
    c.botSpawn = { x: 170 + i * 40, y: 140 };
    return c;
  });
  const actor = {
    clientID: clients[0].clientID,
    isLobbyCreator: true,
    isAdmin: false,
    isAdminBot: false,
  };
  expect(
    game.handleIntent({ type: "toggle_game_start_timer" }, actor).status,
  ).toBe(200);
  await vi.advanceTimersByTimeAsync(10);
  game.prestart();
  game.start();
  const vote = async (i: number, boost: number, ok: boolean) => {
    await mockWsOf(clients[i]).emit({ type: "crew_boost_result", boost, ok });
    await vi.advanceTimersByTimeAsync(1);
  };
  return { game, clients, actor, crewBoosts, vote };
}

test("the site is asked once, by round, and its yes reaches every player", async () => {
  const { game, clients, crewBoosts } = await round(async () => true);
  expect(crewBoosts).toHaveBeenCalledExactlyOnceWith(
    `${game.id}:${game.createdAt}`,
  );
  const start = mockWsOf(clients[1])
    .sent()
    .find((m) => m.type === "start") as any;
  expect(start.gameStartInfo.config.crewBoost).toBe(true);
  expect(game.crewBettingRoster()?.boosts).toBe(true);
  expect(game.crewBoostSeat("2").open).toBe(true);
  expect(game.crewBoostSeat("99").clientID).toBeNull();
});

test.each([
  ["no", async () => false],
  ["an error", async () => Promise.reject(new Error("down"))],
])("%s means a round without help", async (_, answer) => {
  const { game } = await round(answer as () => Promise<boolean>);
  expect(game.hasStarted()).toBe(true);
  expect(game.crewBettingRoster()?.boosts).toBe(false);
  expect(await game.crewBoost("2", "city")).toBe(false);
});

test("nobody can send the purchase themselves", async () => {
  const { game, actor } = await round(async () => true);
  expect(
    game.handleIntent({ type: "crew_boost", boost: 1, kind: "city" }, actor)
      .status,
  ).toBe(403);
});

test("most players decide what happened; the buyer alone does not", async () => {
  const { game, vote } = await round(async () => true);
  const done = vi.fn();
  void game.crewBoost("2", "city").then(done);
  await vote(1, 1, false);
  expect(done).not.toHaveBeenCalled();
  await vote(0, 1, true);
  await vote(2, 1, true);
  expect(done).toHaveBeenCalledExactlyOnceWith(true);
});

test("silence gives nothing, and a stranger to the round gets nothing", async () => {
  const { game } = await round(async () => true);
  const quiet = game.crewBoost("2", "city", 500);
  await vi.advanceTimersByTimeAsync(600);
  expect(await quiet).toBeNull();
  expect(await game.crewBoost("99", "city")).toBe(false);
});
