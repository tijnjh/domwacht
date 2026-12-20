import { TilesetMetadataPlugin } from "3d-tiles-renderer/three/plugins";
import { TilesRenderer } from "3d-tiles-renderer/three";
import { MercatorCoordinate } from "maplibre-gl";
import type { CustomLayerInterface, Map as MapLibre } from "maplibre-gl";
import {
  BufferAttribute,
  BufferGeometry,
  Camera,
  DirectionalLight,
  HemisphereLight,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Scene,
  Vector3,
  Vector4,
  WebGLRenderer,
} from "three";
import type { Object3D } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";

export type ModelStatus = "loading" | "ready" | "outside" | "error";

/** a building as each tile lists it, by its id in the bag (the dutch building register) */
interface Building {
  id: string;
  year: number | null;
  floors: number | null;
  /** roof and ground height, in meters above nap */
  h: number;
  ground: number;
}

/** a building found under a point, and where on it */
export interface BuildingHit {
  building: Building;
  /** the spot on the roof, in the model's own frame: meters east, north and up */
  roof: Vector3;
}

export interface Utrecht3D extends CustomLayerInterface {
  /** the building at a place, or the nearest one within a few meters. needs its tile loaded */
  locate: (lon: number, lat: number) => BuildingHit | undefined;
  /** lights up one building, by its bag id */
  highlight: (id: string | undefined) => void;
  /** where a point in the model's frame is on screen in css pixels, as of the last frame */
  project: (point: Vector3) => { x: number; y: number } | undefined;
  /** counts up each time a tile arrives, so a place that found nothing can look again */
  generation: () => number;
  /** runs after each frame the model draws */
  onFrame: (callback: (() => void) | undefined) => void;
}

/** the list of buildings on the tile a mesh belongs to, from the tile's glTF extras */
function buildingsOf(object: Object3D): Array<Building> | undefined {
  for (let node: Object3D | null = object; node; node = node.parent) {
    const list: unknown = node.userData["buildings"];
    if (Array.isArray(list)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the tileset's own format
      return list as Array<Building>;
    }
  }
  return undefined;
}

function isMesh(object: Object3D): object is Mesh {
  return "isMesh" in object && object.isMesh === true;
}

/** each vertex of a building mesh carries the index of its building in the tile's list */
function batchOf(object: Object3D) {
  return isMesh(object) ? object.geometry.getAttribute("_batchid") : undefined;
}

/** a copy of the triangles of one building in a tile mesh, to draw over it */
function trianglesOf(mesh: Mesh, batch: number) {
  const ids = mesh.geometry.getAttribute("_batchid");
  const position = mesh.geometry.getAttribute("position");
  const index = mesh.geometry.getIndex();
  const count = index ? index.count : position.count;
  const corners: Array<number> = [];

  for (let i = 0; i < count; i += 3) {
    const a = index ? index.getX(i) : i;
    if (ids.getX(a) !== batch) {
      continue;
    }
    for (let k = 0; k < 3; k++) {
      const vertex = index ? index.getX(i + k) : i + k;
      corners.push(position.getX(vertex), position.getY(vertex), position.getZ(vertex));
    }
  }

  if (corners.length === 0) {
    return undefined;
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(corners), 3));
  return geometry;
}

/** looks a few meters around a point that is not on a building, nearest first */
const around = [4, 8].flatMap((radius) =>
  Array.from({ length: 8 }, (_, step) => {
    const angle = (step / 8) * Math.PI * 2;
    return [Math.cos(angle) * radius, Math.sin(angle) * radius] as const;
  }),
);

export function buildings(map: MapLibre, report: (status: ModelStatus) => void): Utrecht3D {
  const scene = new Scene();
  const camera = new Camera();
  camera.matrixWorldAutoUpdate = false;
  const sun = new DirectionalLight(0xff_ff_ff, 1.8);
  sun.position.set(-1, -2, 3);
  const sky = new HemisphereLight(0xff_ff_ff, 0xc0_c8_d0, 1.9);
  sky.position.set(0, 0, 1);
  scene.add(sun, sky);

  // The tileset applies its own glTF Y-up to RD Z-up rotation and RD
  // translation. Recenter before rendering to preserve local precision.
  const tiles = new TilesRenderer("/utrecht-model/3dtiles/tileset_q2.json");
  tiles.group.position.set(-136_858, -455_907, 0);
  tiles.group.updateMatrixWorld(true);
  scene.add(tiles.group);
  tiles.setCamera(camera);
  // Loading all siblings and ancestors fills the cache before downtown can render.
  tiles.loadAncestors = false;
  tiles.loadSiblings = false;
  tiles.registerPlugin(new TilesetMetadataPlugin());
  tiles.errorTarget = 1.5;
  tiles.lruCache.minBytesSize = 96 * 1024 * 1024;
  tiles.lruCache.maxBytesSize = 512 * 1024 * 1024;
  let status: ModelStatus = "loading";
  let failed = false;
  tiles.addEventListener("load-error", () => {
    failed = true;
    map.triggerRepaint();
  });
  const repaint = () => map.triggerRepaint();
  tiles.addEventListener("needs-update", repaint);

  const origin = MercatorCoordinate.fromLngLat([5.12248127376, 52.09112362284], -2);
  const unit = origin.meterInMercatorCoordinateUnits();
  const model = new Matrix4()
    .makeTranslation(origin.x, origin.y, origin.z)
    .multiply(new Matrix4().makeScale(unit, -unit, unit))
    .multiply(new Matrix4().makeRotationZ(0.00365));
  const toModel = model.clone().invert();

  // from the model's frame to the screen, as of the last frame drawn
  const toScreen = new Matrix4();
  const clip = new Vector4();
  let frame: (() => void) | undefined;

  let generation = 0;
  let highlighted: string | undefined;
  let highlights: Array<Mesh> = [];
  const glow = new MeshBasicMaterial({
    color: 0xc4_f5_42,
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
  });

  function drawHighlight() {
    for (const mesh of highlights) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
    }
    highlights = [];
    if (!highlighted) {
      return;
    }
    const meshes: Array<Mesh> = [];
    tiles.group.traverse((object) => {
      if (isMesh(object) && batchOf(object)) {
        meshes.push(object);
      }
    });
    for (const mesh of meshes) {
      const batch = buildingsOf(mesh)?.findIndex((building) => building.id === highlighted) ?? -1;
      const geometry = batch === -1 ? undefined : trianglesOf(mesh, batch);
      if (geometry) {
        const overlay = new Mesh(geometry, glow);
        overlay.renderOrder = 1;
        mesh.add(overlay);
        highlights.push(overlay);
      }
    }
  }

  // the overlay goes with a tile that is unloaded
  tiles.addEventListener("dispose-model", ({ scene: gone }) => {
    highlights = highlights.filter((mesh) => {
      let node: Object3D | null = mesh;
      while (node && node !== gone) {
        node = node.parent;
      }
      if (node) {
        mesh.removeFromParent();
        mesh.geometry.dispose();
      }
      return !node;
    });
  });

  // a new tile brings its own copy of the building, at its own detail
  tiles.addEventListener("load-model", () => {
    generation += 1;
    if (highlighted) {
      drawHighlight();
    }
  });

  const raycaster = new Raycaster();
  const down = new Vector3(0, 0, -1);
  const from = new Vector3();

  function hitAt(x: number, y: number) {
    raycaster.set(from.set(x, y, 1000), down);
    for (const hit of raycaster.intersectObject(tiles.group, true)) {
      const batch = batchOf(hit.object);
      const building =
        batch && hit.face ? buildingsOf(hit.object)?.[batch.getX(hit.face.a)] : undefined;
      if (building) {
        return { building, roof: hit.point.clone() };
      }
    }
    return undefined;
  }

  function locate(lon: number, lat: number) {
    const mercator = MercatorCoordinate.fromLngLat([lon, lat]);
    const point = new Vector3(mercator.x, mercator.y, 0).applyMatrix4(toModel);
    tiles.group.updateMatrixWorld(true);
    const inside = hitAt(point.x, point.y);
    if (inside) {
      return inside;
    }
    for (const [dx, dy] of around) {
      const near = hitAt(point.x + dx, point.y + dy);
      if (near) {
        return near;
      }
    }
    return undefined;
  }
  const textures = new KTX2Loader().setWorkerLimit(2);
  let renderer: WebGLRenderer;
  return {
    id: "utrecht-3d",
    locate,
    highlight(id) {
      if (id !== highlighted) {
        highlighted = id;
        drawHighlight();
        map.triggerRepaint();
      }
    },
    project(point) {
      clip.set(point.x, point.y, point.z, 1).applyMatrix4(toScreen);
      if (clip.w <= 0) {
        return undefined;
      }
      const canvas = map.getCanvas();
      return {
        x: ((clip.x / clip.w + 1) / 2) * canvas.clientWidth,
        y: ((1 - clip.y / clip.w) / 2) * canvas.clientHeight,
      };
    },
    generation: () => generation,
    onFrame(callback) {
      frame = callback;
    },
    type: "custom",
    renderingMode: "2d",
    onAdd(_, gl) {
      renderer = new WebGLRenderer({ canvas: map.getCanvas(), context: gl });
      renderer.autoClear = false;
      textures.detectSupport(renderer);
      const loader = new GLTFLoader(tiles.manager)
        .setMeshoptDecoder(MeshoptDecoder)
        .setKTX2Loader(textures);
      tiles.manager.addHandler(/\.gl(?:tf|b)$/, loader);
    },
    render(gl, args) {
      // Separate projection from view so tile selection uses the real
      // camera position and field of view, including dashboard padding.
      camera.projectionMatrix.fromArray(args.projectionMatrix);
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      camera.matrixWorldInverse
        .fromArray(args.defaultProjectionData.mainMatrix)
        .multiply(model)
        .premultiply(camera.projectionMatrixInverse);
      camera.matrixWorld.copy(camera.matrixWorldInverse).invert();
      tiles.setResolution(camera, gl.drawingBufferWidth, gl.drawingBufferHeight);
      tiles.update();
      const next =
        tiles.visibleTiles.size > 0
          ? "ready"
          : failed
            ? "error"
            : tiles.root && tiles.loadProgress === 1
              ? "outside"
              : "loading";
      if (next !== status && (next === "ready" || !map.isMoving())) {
        status = next;
        report(next);
      }
      // MapLibre assigns a single depth to a 2D layer. Use the full
      // range within the model so buildings occlude more distant tiles.
      renderer.resetState();
      gl.depthRange(0, 1);
      renderer.clearDepth();
      renderer.render(scene, camera);

      // Live layers are drawn afterwards, including markers at ground level.
      renderer.clearDepth();

      toScreen.fromArray(args.defaultProjectionData.mainMatrix).multiply(model);
      frame?.();
    },
    onRemove() {
      tiles.removeEventListener("needs-update", repaint);
      tiles.dispose();
      textures.dispose();
      glow.dispose();
      renderer.dispose();
    },
  };
}
