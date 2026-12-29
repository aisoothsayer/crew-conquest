import { GameMapSize, GameMapType } from "@openfront/engine-api/game/GameTypes";
import { genTerrainFromBin } from "@openfront/engine-lib/game/TerrainMapLoader";
import assets from "crew-asset-manifest";

// Map land, read from the same published files the players' browsers load.
// One map is kept: a normal map is a few megabytes and the room has 128 MB.
let read: (path: string) => Promise<Response> = async () => {
  throw new Error("Map files are not connected.");
};
export function connectMapFiles(reader: typeof read): void {
  read = reader;
}
let kept: { key: string; terrain: ReturnType<typeof load> } | null = null;

async function file(path: string): Promise<Response> {
  const published = (assets as Record<string, string>)[path];
  if (!published) throw new Error(`Map file ${path} is not published.`);
  const response = await read(published);
  if (!response.ok) throw new Error(`Map file ${path}: ${response.status}`);
  return response;
}
async function load(map: GameMapType, size: GameMapSize) {
  const folder = Object.keys(GameMapType)
    .find((k) => GameMapType[k as keyof typeof GameMapType] === map)!
    .toLowerCase();
  const compact = size === GameMapSize.Compact;
  const [manifest, bytes] = await Promise.all([
    file(`maps/${folder}/manifest.json`).then((r) => r.json<any>()),
    file(`maps/${folder}/${compact ? "map4x.bin" : "map.bin"}`).then((r) =>
      r.arrayBuffer(),
    ),
  ]);
  return genTerrainFromBin(
    compact ? manifest.map4x : manifest.map,
    new Uint8Array(bytes),
  );
}
export function crewPlacementTerrain(map: GameMapType, size: GameMapSize) {
  const key = `${map}:${size}`;
  if (kept?.key === key) return kept.terrain;
  const terrain = load(map, size);
  kept = { key, terrain };
  terrain.catch(() => {
    if (kept?.terrain === terrain) kept = null;
  });
  return terrain;
}
