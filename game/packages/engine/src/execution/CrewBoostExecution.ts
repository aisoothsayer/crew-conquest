import { TileRef } from "@openfront/engine-api/game/GameMap";
import { Difficulty, UnitType } from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import {
  CrewBoostKind,
  CrewBoostKindSchema,
} from "@openfront/engine-api/Schemas";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { zInt, zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { simpleHash } from "@openfront/engine-lib/Util";
import { z } from "zod";
import { Execution, Game, Player } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { ConstructionExecution } from "./ConstructionExecution";
import { crewBrain } from "./nation/CrewBotStrategy";
import { randTerritoryTileArray } from "./nation/NationUtils";

const LEVELS: Difficulty[] = [
  Difficulty.Easy,
  Difficulty.Medium,
  Difficulty.Hard,
  Difficulty.Impossible,
];
const LEVEL: Partial<Record<CrewBoostKind, Difficulty>> = {
  medium: Difficulty.Medium,
  hard: Difficulty.Hard,
};
const BUILDING: Partial<Record<CrewBoostKind, UnitType>> = {
  city: UnitType.City,
  factory: UnitType.Factory,
  port: UnitType.Port,
  sam: UnitType.SAMLauncher,
};
// Random spots looked at before saying there is no room.
const SPOTS = 60;

/**
 * Help a viewer bought for the country they placed: a smarter level for the
 * rest of the match, or one building on a random spot of its own land. It
 * happens in one tick, or not at all, and says which.
 */
export class CrewBoostExecution implements Execution {
  private mg: Game;
  private active = true;

  constructor(
    private player: Player,
    private boost: number,
    private kind: CrewBoostKind,
  ) {}

  init(mg: Game): void {
    this.mg = mg;
  }

  tick(ticks: number): void {
    this.active = false;
    let tile: TileRef | null = null;
    let ok = false;
    if (this.mg.config().gameConfig().crewBoost && this.player.isAlive()) {
      const level = LEVEL[this.kind];
      const building = BUILDING[this.kind];
      if (level !== undefined) {
        const now = crewBrain(this.mg, this.player);
        ok = LEVELS.indexOf(level) === LEVELS.indexOf(now) + 1;
        if (ok) this.player.setCrewBrain(level);
      } else if (building !== undefined) {
        tile = this.build(building, ticks);
        ok = tile !== null;
      }
    }
    this.mg.addUpdate({
      type: GameUpdateType.CrewBoost,
      boost: this.boost,
      playerID: this.player.id(),
      kind: this.kind,
      ok,
      tile,
    });
  }

  private build(type: UnitType, ticks: number): TileRef | null {
    if (this.mg.config().isUnitDisabled(type)) return null;
    // The BooBucks paid for it, so the country's own gold is left as it was.
    const gold = this.player.gold();
    const cost = this.mg.unitInfo(type).cost(this.mg, this.player);
    this.player.addGold(cost);
    for (const tile of this.spots(type, ticks)) {
      const spot = this.player.canBuild(type, tile);
      if (spot === false) continue;
      const work = new ConstructionExecution(this.player, type, tile);
      work.init(this.mg, ticks);
      // Starts it now: next tick the country might have spent the gold.
      work.tick(ticks);
      this.mg.addExecution(work);
      return spot;
    }
    this.player.removeGold(this.player.gold() - gold);
    return null;
  }

  private spots(type: UnitType, ticks: number): TileRef[] {
    const random = new PseudoRandom(
      simpleHash(this.player.id()) + this.boost * 7919 + ticks,
    );
    if (type !== UnitType.Port)
      return randTerritoryTileArray(random, this.mg, this.player, SPOTS);
    const shore: TileRef[] = [];
    this.player.borderTiles().forEach((tile) => {
      if (this.mg.isShore(tile)) shore.push(tile);
    });
    return random.shuffleArray(shore).slice(0, SPOTS);
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return CrewBoostExecutionSnapshot.write({
      active: this.active,
      player: w.player(this.player),
      boost: this.boost,
      kind: this.kind,
    });
  }

  restoreSnapshot(s: CrewBoostState, r: SnapshotReader): void {
    this.mg = r.game;
    this.active = s.active;
    this.player = r.player(s.player);
    this.boost = s.boost;
    this.kind = s.kind;
  }
}

const CrewBoostStateSchema = z.object({
  active: z.boolean(),
  player: zPlayerRef(),
  boost: zInt(),
  kind: CrewBoostKindSchema,
});
type CrewBoostState = z.infer<typeof CrewBoostStateSchema>;

export const CrewBoostExecutionSnapshot = execSnapshotType({
  name: "CrewBoost",
  version: 1,
  schema: CrewBoostStateSchema,
  cls: () => CrewBoostExecution,
});
