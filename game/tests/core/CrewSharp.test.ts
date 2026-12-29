import {
  Difficulty,
  GameType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameMapImpl } from "@openfront/engine-lib/game/GameMapImpl";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import {
  crewBrain,
  playsSharp,
  strikesNow,
  usesCrewStrategy,
} from "@openfront/engine/execution/nation/CrewBotStrategy";
import { createGame } from "@openfront/engine/game/GameImpl";
import { testGameConfig } from "../util/Wire";

function fixture(difficulty: Difficulty, crewSharp?: boolean) {
  const map = new GameMapImpl(
    100,
    100,
    new Uint8Array(10000).fill(0x80),
    10000,
  );
  const game = createGame(
    [],
    [],
    map,
    map,
    new EngineConfig(
      testGameConfig({ gameType: GameType.Private, difficulty, crewSharp }),
      false,
    ),
  );
  const add = (name: string, type: PlayerType, client: string | null) =>
    game.addPlayer(new PlayerInfo(name, type, client, name));
  return {
    game,
    map: add("Map", PlayerType.Nation, null),
    placed: add("Placed", PlayerType.Nation, "crew0001"),
    human: add("Human", PlayerType.Human, "crew0002"),
  };
}

test("sharp covers every computer country above Easy, and never a person", () => {
  for (const level of [Difficulty.Medium, Difficulty.Hard]) {
    const { game, map, placed, human } = fixture(level, true);
    expect(playsSharp(game, map)).toBe(true);
    expect(playsSharp(game, placed)).toBe(true);
    expect(playsSharp(game, human)).toBe(false);
    expect(usesCrewStrategy(game, placed)).toBe(false);
  }
  const easy = fixture(Difficulty.Easy, true);
  expect(playsSharp(easy.game, easy.map)).toBe(false);
});

test("matches without the setting play as before", () => {
  const { game, map, placed } = fixture(Difficulty.Hard);
  expect(playsSharp(game, map)).toBe(false);
  expect(usesCrewStrategy(game, placed)).toBe(true);
});

test("one country can be made smarter than its match without more troops", () => {
  const { game, map, placed } = fixture(Difficulty.Easy, true);
  game.forEachTile((t) => (game.x(t) < 50 ? map : placed).conquer(t));
  const before = game.config().maxTroops(placed);
  placed.setCrewBrain(Difficulty.Hard);
  expect(crewBrain(game, placed)).toBe(Difficulty.Hard);
  expect(playsSharp(game, placed)).toBe(true);
  expect(playsSharp(game, map)).toBe(false);
  expect(game.config().maxTroops(placed)).toBe(before);
});

test("bombs wait for an economy, then take turns with building", () => {
  const { game, map } = fixture(Difficulty.Hard, true);
  game.forEachTile((t) => map.conquer(t));
  game.endSpawnPhase();
  const seen = new Set<boolean>();
  const watch = () => {
    for (let i = 0; i < 900; i += 50) {
      seen.add(strikesNow(game, map));
      for (let j = 0; j < 50; j++) game.executeNextTick();
    }
  };
  watch();
  expect([...seen]).toEqual([false]);
  for (const [x, y] of [
    [20, 20],
    [20, 80],
    [80, 20],
    [80, 80],
  ])
    map
      .buildUnit(UnitType.City, game.ref(x, y), {})
      .setUnderConstruction(false);
  watch();
  expect(seen.has(true)).toBe(true);
});
