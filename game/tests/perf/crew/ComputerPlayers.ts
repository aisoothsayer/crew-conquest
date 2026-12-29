// Plays whole matches between computer countries and prints what they did:
//   npx tsx tests/perf/crew/ComputerPlayers.ts <Easy|Medium|Hard|Impossible> [sharp] [seed] [minutes]
import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameMode,
  GameType,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameConfig, GameStartInfo } from "@openfront/engine-api/Schemas";
import { loadTerrainMap } from "@openfront/engine-lib/game/TerrainMapLoader";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { simpleHash } from "@openfront/engine-lib/Util";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { NationExecution } from "@openfront/engine/execution/NationExecution";
import { createGame } from "@openfront/engine/game/GameImpl";
import { createNationsForGame } from "@openfront/engine/game/NationCreation";
import { GameRunner } from "@openfront/engine/GameRunner";
import { loadMapFiles } from "@openfront/shared/GameMapLoader";
import path from "path";
import { fileURLToPath } from "url";
import { NodeGameMapLoader } from "../fullgame/NodeGameMapLoader";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const [level = "Easy", sharp = "", seed = "crew-1", minutes = "12"] =
  process.argv.slice(2);
console.debug = () => {};

const gameConfig = {
  gameMap: GameMapType.UnitedStates,
  gameMapSize: GameMapSize.Compact,
  gameMode: GameMode.FFA,
  gameType: GameType.Singleplayer,
  difficulty:
    Difficulty[
      level.split(":")[0].replace(/[+!]/g, "") as keyof typeof Difficulty
    ],
  nations: 12,
  donateGold: false,
  donateTroops: false,
  bots: 48,
  infiniteGold: false,
  infiniteTroops: false,
  instantBuild: false,
  randomSpawn: false,
  ...(sharp === "sharp" ? { crewSharp: true } : {}),
} as GameConfig;
const start = {
  gameID: seed,
  lobbyCreatedAt: 0,
  config: gameConfig,
  players: [],
} as GameStartInfo;
const terrain = await loadTerrainMap(
  await loadMapFiles(
    new NodeGameMapLoader(path.join(root, "resources/maps")),
    gameConfig.gameMap,
    gameConfig.gameMapSize,
  ),
);
const game = createGame(
  [],
  createNationsForGame(
    start,
    terrain.nations,
    terrain.additionalNations,
    0,
    new PseudoRandom(simpleHash(seed)),
  ),
  terrain.gameMap,
  terrain.miniGameMap,
  new EngineConfig(gameConfig, false),
  terrain.teamGameSpawnAreas,
);
// "Hard:Hard+" puts plain countries against sharp ones in the same match, on
// equal terms: the setting is switched per country while that one is thinking.
const [levelA, levelB] = level.split(":");
if (levelB) {
  const live = game.config().gameConfig() as { crewSharp?: boolean };
  const sharpNations = new Set<unknown>(
    game.nations().filter((_, i) => (i % 2 ? levelB : levelA).includes("+")),
  );
  const proto = NationExecution.prototype;
  for (const name of ["init", "tick"] as const) {
    const original = proto[name] as (arg: never) => void;
    (proto as unknown as Record<string, unknown>)[name] = function (
      this: { nation: unknown },
      arg: never,
    ) {
      live.crewSharp = sharpNations.has(this.nation);
      original.call(this, arg);
      live.crewSharp = false;
    };
  }
}
let broke: string | undefined;
const runner = new GameRunner(
  game,
  new Executor(game, seed, undefined),
  (gu) => {
    if ("errMsg" in gu) broke = gu.errMsg + (gu.stack ?? "");
  },
);
runner.init();
const kinds = [
  UnitType.City,
  UnitType.Port,
  UnitType.Factory,
  UnitType.DefensePost,
  UnitType.MissileSilo,
  UnitType.SAMLauncher,
] as const;
const launched = [
  UnitType.AtomBomb,
  UnitType.HydrogenBomb,
  UnitType.MIRV,
  UnitType.Warship,
  UnitType.TransportShip,
] as const;
const seen = new Map<string, Set<number>>(launched.map((k) => [k, new Set()]));
let turn = 0;
const step = () => {
  runner.addTurn({ turnNumber: turn++, intents: [] });
  runner.executeNextTick();
  if (broke) throw new Error(broke);
};
while (game.inSpawnPhase()) step();
// A "!" gives that side the Impossible brain without its extra troops.
if (levelB)
  game.nations().forEach((n, i) => {
    if ((i % 2 ? levelB : levelA).includes("!"))
      game.player(n.playerInfo.id).setCrewBrain(Difficulty.Impossible);
  });
const zero = game.ticks();
const begun = performance.now();
let slowest = 0;
for (let t = 1; t <= Number(minutes) * 600; t++) {
  const at = performance.now();
  step();
  slowest = Math.max(slowest, performance.now() - at);
  for (const k of launched)
    for (const u of game.units(k)) seen.get(k)!.add(u.id());
  if (t % 1200 === 0) {
    const all = game.players().filter((p) => p.type() === PlayerType.Nation);
    const alive = all.filter((p) => p.isAlive());
    const land = game.numLandTiles();
    const top = [...alive].sort(
      (a, b) => b.numTilesOwned() - a.numTilesOwned(),
    )[0];
    const held =
      alive.reduce((s, p) => s + p.numTilesOwned(), 0) / Math.max(1, land);
    const built = kinds
      .map((k) => `${k} ${alive.reduce((s, p) => s + p.unitsOwned(k), 0)}`)
      .join(", ");
    console.log(
      `${level}${sharp ? "+" + sharp : ""} ${(game.ticks() - zero) / 600}m: ${alive.length} left, land ${(held * 100).toFixed(0)}%, top ${((top.numTilesOwned() / land) * 100).toFixed(0)}% with ${Math.round(top.troops() / 10)} troops | ${built} | sent so far: ${launched.map((k) => `${k} ${seen.get(k)!.size}`).join(", ")}`,
    );
  }
}
if (levelB) {
  const tally = [0, 1].map((side) =>
    game.nations().reduce(
      (s, n, i) => {
        const p = game.player(n.playerInfo.id);
        if (i % 2 === side && p.isAlive()) {
          s.alive++;
          s.land += p.numTilesOwned() / game.numLandTiles();
          s.troops += p.troops() / 10;
        }
        return s;
      },
      { alive: 0, land: 0, troops: 0 },
    ),
  );
  tally.forEach((t, i) =>
    console.log(
      `RESULT ${seed} ${[levelA, levelB][i]}: ${t.alive} alive, ${(t.land * 100).toFixed(0)}% land, ${t.troops.toFixed(0)} troops`,
    ),
  );
}
console.log(
  `${((performance.now() - begun) / 1000).toFixed(0)}s, slowest step ${slowest.toFixed(0)}ms`,
);
