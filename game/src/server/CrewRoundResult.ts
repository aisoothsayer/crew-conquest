import type { AllPlayersStats, Winner } from "@openfront/engine-api/Schemas";
import type { LiveStats } from "@openfront/shared/WireSchemas";

// Who played a finished Crew round and how it went, for the badges on Danny's
// website. Worked out after the round from what the players' browsers already
// agreed on, so nothing here can change a round.
export interface CrewRoundResult {
  gameId: string;
  map: string;
  mode: "active" | "versus" | "viewer-bots";
  players: {
    twitchId: string;
    won: boolean;
    // Placed better than Danny, who was in the round too.
    beatHost: boolean;
    // Won after being the smallest country on the map.
    tiny: boolean;
  }[];
}

// The first minutes say nothing about who is small: everybody is.
export const SMALL_FROM_TURN = 1500;
// The one country with the least land, if at least three are still in it.
export function smallestCountry(stats: LiveStats): string | null {
  if (stats.turn < SMALL_FROM_TURN) return null;
  const alive = stats.players
    .filter((p) => p.isAlive)
    .sort((a, b) => a.tilesOwned - b.tilesOwned);
  return alive.length >= 3 && alive[0].tilesOwned < alive[1].tilesOwned
    ? alive[0].clientID
    : null;
}

export function crewRoundResult(round: {
  gameId: string;
  map: string;
  mode: CrewRoundResult["mode"];
  players: { clientID: string; twitchId?: string; host: boolean }[];
  winner: Winner;
  stats: AllPlayersStats;
  wasSmallest: ReadonlySet<string>;
  // Still connected when the round ended.
  here: (clientID: string) => boolean;
}): CrewRoundResult | null {
  const { winner, stats } = round;
  if (!winner) return null;
  const winners = new Set<string>(
    winner[0] === "player"
      ? [winner[1]]
      : winner[0] === "team"
        ? winner.slice(2)
        : [],
  );
  // To the end: won, beaten on the way, or still there. A placed bot plays on
  // without its owner.
  const played = (id: string) =>
    round.mode === "viewer-bots" ||
    winners.has(id) ||
    stats[id]?.deathPosition !== undefined ||
    round.here(id);
  // Lower is better: still standing by land, then the last ones beaten.
  const ahead = (a: string, b: string) => {
    if (winners.has(a) !== winners.has(b)) return winners.has(a);
    if (round.mode === "versus") return false;
    const [x, y] = [stats[a], stats[b]];
    const [fellX, fellY] = [x?.deathPosition, y?.deathPosition];
    if (fellX === undefined && fellY === undefined)
      return (x?.finalTiles ?? 0n) > (y?.finalTiles ?? 0n);
    if (fellX === undefined || fellY === undefined) return fellX === undefined;
    return fellX < fellY;
  };
  const host = round.players.find((p) => p.host && played(p.clientID));
  const players = round.players
    .filter((p) => p.twitchId !== undefined && played(p.clientID))
    .map((p) => ({
      twitchId: p.twitchId!,
      won: winners.has(p.clientID),
      beatHost:
        host !== undefined && p !== host && ahead(p.clientID, host.clientID),
      tiny: winners.has(p.clientID) && round.wasSmallest.has(p.clientID),
    }));
  return players.length
    ? { gameId: round.gameId, map: round.map, mode: round.mode, players }
    : null;
}
