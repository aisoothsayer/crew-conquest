import {
  Difficulty,
  GameType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  CrewBoostUpdate,
  GameUpdateType,
} from "@openfront/engine-api/game/GameUpdates";
import { CrewBoostKind } from "@openfront/engine-api/Schemas";
import { CrewBoostExecution } from "@openfront/engine/execution/CrewBoostExecution";
import { crewBrain } from "@openfront/engine/execution/nation/CrewBotStrategy";
import { Game, Player } from "@openfront/engine/game/Game";
import { setup } from "../util/Setup";

async function match(crewBoost = true, size = 20) {
  const game = await setup("plains", {
    gameType: GameType.Private,
    difficulty: Difficulty.Hard,
    crewSharp: true,
    crewBoost,
  });
  const add = (id: string, client: string | null) =>
    game.addPlayer(new PlayerInfo(id, PlayerType.Nation, client, id));
  const mia = add("Mia", "crew0001");
  const map = add("Map", null);
  for (let x = 0; x < size; x++)
    for (let y = 0; y < size; y++) mia.conquer(game.ref(x + 5, y + 5));
  map.conquer(game.ref(60, 60));
  while (game.inSpawnPhase()) game.executeNextTick();
  return { game, mia, map };
}
function buy(game: Game, player: Player, kind: CrewBoostKind, boost = 1) {
  game.addExecution(new CrewBoostExecution(player, boost, kind));
  for (let i = 0; i < 3; i++) {
    const update = game.executeNextTick()[GameUpdateType.CrewBoost][0] as
      | CrewBoostUpdate
      | undefined;
    if (update) return update;
  }
  throw new Error("no answer");
}

test("placed countries start on Easy only when help is on, and climb one level at a time", async () => {
  const { game, mia, map } = await match();
  expect(crewBrain(game, mia)).toBe(Difficulty.Easy);
  expect(crewBrain(game, map)).toBe(Difficulty.Hard);
  expect(buy(game, mia, "hard").ok).toBe(false);
  expect(buy(game, mia, "medium").ok).toBe(true);
  expect(buy(game, mia, "medium").ok).toBe(false);
  expect(buy(game, mia, "hard").ok).toBe(true);
  expect(crewBrain(game, mia)).toBe(Difficulty.Hard);
});

test("without help on nothing changes and it says so", async () => {
  const { game, mia } = await match(false);
  expect(crewBrain(game, mia)).toBe(Difficulty.Hard);
  expect(buy(game, mia, "city").ok).toBe(false);
  expect(mia.units(UnitType.City)).toHaveLength(0);
});

test("a building lands on its own land and costs the country nothing", async () => {
  const { game, mia } = await match();
  for (const [i, [kind, type]] of (
    [
      ["city", UnitType.City],
      ["factory", UnitType.Factory],
      ["sam", UnitType.SAMLauncher],
    ] as [CrewBoostKind, UnitType][]
  ).entries()) {
    const before = mia.gold();
    const update = buy(game, mia, kind, i + 1);
    expect(update).toMatchObject({ ok: true, boost: i + 1, playerID: "Mia" });
    expect(game.owner(update.tile!)).toBe(mia);
    expect(mia.units(type)).toHaveLength(1);
    expect(mia.gold()).toBeGreaterThanOrEqual(before);
    expect(mia.gold() - before).toBeLessThan(
      game.unitInfo(type).cost(game, mia),
    );
  }
});

test("no water means no port, no gold kept, and a plain no", async () => {
  const { game, mia } = await match();
  const before = mia.gold();
  const update = buy(game, mia, "port");
  expect(update).toMatchObject({ ok: false, tile: null });
  expect(mia.units(UnitType.Port)).toHaveLength(0);
  expect(mia.gold() - before).toBeLessThan(10_000n);
});

test("the same purchase picks the same spot in every player's copy", async () => {
  const spots = [];
  for (let i = 0; i < 2; i++) {
    const { game, mia } = await match();
    spots.push(buy(game, mia, "city", 7).tile);
  }
  expect(spots[0]).not.toBeNull();
  expect(spots[1]).toBe(spots[0]);
});
