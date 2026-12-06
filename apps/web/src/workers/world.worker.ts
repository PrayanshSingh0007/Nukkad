import { PACK_VERSION, decodePack } from '@nukkad/shared';
import type { WirePack } from '@nukkad/shared';
import { GROUND_MAP_SIZE, MINI_MAP_SIZE, clearMainRoads, placeSpeedBumps, paintMiniMap, streetLabels, namedRoads, buildTrafficRoutes, buildWalkRoutes, findSpawn, buildChunk, buildTerrainMesh, buildWaterMesh, meshBuffers, paintGroundMap, paintOpenGround, prepareWorld } from '@nukkad/worldgen';
import type { ChunkLod, PreparedWorld } from '@nukkad/worldgen';
import type { FromWorker, ToWorker } from './protocol.ts';

/**
 * The world worker: downloads the Area Pack and builds every mesh here, in the
 * background, so the page never freezes. Finished arrays are handed to the page
 * without copying (they are "transferred").
 */
interface WorkerScope {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

let world: PreparedWorld | null = null;

async function load(url: string): Promise<void> {
  scope.postMessage({ type: 'progress', stage: 'download' });
  const fetchStart = performance.now();
  const response = await fetch(url);
  if (!response.ok) {
    let message = `The server answered with error ${response.status}.`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      // keep the generic message
    }
    throw new Error(message);
  }
  const text = await response.text();
  const wire = JSON.parse(text) as WirePack;
  if (wire.v !== PACK_VERSION) throw new Error('This place was saved by a different version of Nukkad. Reload the page.');
  const pack = decodePack(wire);
  // Main roads stay drivable: no buildings, trees or lamps standing on them.
  clearMainRoads(pack);
  const fetchMs = performance.now() - fetchStart;

  scope.postMessage({ type: 'progress', stage: 'build' });
  const prepareStart = performance.now();
  world = prepareWorld(pack);
  const terrain = buildTerrainMesh(world.terrain);
  const pixels = paintGroundMap(pack, GROUND_MAP_SIZE);
  const open = paintOpenGround(pack, GROUND_MAP_SIZE);
  const miniMap = paintMiniMap(pack, MINI_MAP_SIZE);
  const water = buildWaterMesh(pack, world.originalTerrain);
  // The worker keeps its own copies of the terrain and props for later chunk builds.
  const heights = world.terrain.heights.slice();
  const props = {
    trees: world.props.trees.slice(),
    lamps: world.props.lamps.slice(),
    benches: world.props.benches.slice(),
    vehicles: world.props.vehicles.slice(),
    stalls: world.props.stalls.slice(),
    stops: world.props.stops.slice(),
    tanks: world.props.tanks.slice(),
    gateLamps: world.props.gateLamps.slice(),
    cables: world.props.cables.slice(),
    stringLights: world.props.stringLights.slice(),
    posters: world.props.posters.slice(),
  };
  const bumps = placeSpeedBumps(pack, world.terrain);
  const prepareMs = performance.now() - prepareStart;

  scope.postMessage(
    {
      type: 'ready',
      info: {
        id: pack.id,
        lat: pack.lat,
        lng: pack.lng,
        halfSize: pack.halfSize,
        chunksPerSide: world.chunksPerSide,
        timeZone: pack.timeZone,
        attribution: pack.attribution,
        stats: pack.stats,
        flatTerrain: pack.terrain.flat === 1,
        spawn: findSpawn(pack),
        downloadBytes: Number(response.headers.get('content-length')) || 0,
        packBytes: text.length,
        fetchMs,
        prepareMs,
      },
      terrain,
      terrainHeights: { size: world.terrain.size, cell: world.terrain.cell, half: world.terrain.half, base: world.terrain.base, heights },
      groundMap: { size: GROUND_MAP_SIZE, pixels, open },
      miniMap: { size: MINI_MAP_SIZE, pixels: miniMap, streets: streetLabels(pack) },
      roads: namedRoads(pack),
      water,
      props,
      places: pack.places,
      // More routes in bigger areas, so the streets near you stay as busy (Bengaluru-busy:
      // about half as many again as before, 2026-12-04).
      traffic: buildTrafficRoutes(pack, Math.min(640, Math.round(108 * (pack.halfSize / 600) ** 2))),
      walkers: buildWalkRoutes(pack, Math.min(1400, Math.round(245 * (pack.halfSize / 600) ** 2))),
      doors: world.doors,
      pitches: pack.areas.filter((a) => a.kind === 'pitch').map((a) => ({ ring: a.ring.map((v) => v / 10), sport: a.sport ?? '', surface: a.surface ?? '' })),
      bumps,
    },
    [
      terrain.positions.buffer,
      terrain.normals.buffer,
      terrain.uvs.buffer,
      terrain.indices.buffer,
      heights.buffer,
      pixels.buffer,
      open.buffer,
      miniMap.buffer,
      props.trees.buffer,
      props.lamps.buffer,
      props.benches.buffer,
      props.vehicles.buffer,
      props.stalls.buffer,
      props.stops.buffer,
      props.tanks.buffer,
      props.gateLamps.buffer,
      props.cables.buffer,
      props.stringLights.buffer,
      props.posters.buffer,
      bumps.buffer,
      ...meshBuffers(water),
    ],
  );
}

function chunk(cx: number, cz: number, lod: ChunkLod): void {
  if (!world) throw new Error('The world is not loaded yet.');
  const start = performance.now();
  const data = buildChunk(world, cx, cz, lod);
  scope.postMessage({ type: 'chunk', chunk: data, buildMs: performance.now() - start }, [
    ...meshBuffers(data.buildings),
    ...meshBuffers(data.ground),
  ]);
}

scope.onmessage = (event) => {
  const message = event.data;
  const fail = (error: unknown): void => {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  };
  try {
    if (message.type === 'load') load(message.url).catch(fail);
    else chunk(message.cx, message.cz, message.lod);
  } catch (error) {
    fail(error);
  }
};
