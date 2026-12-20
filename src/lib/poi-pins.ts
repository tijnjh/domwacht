import { poiColors } from "#lib/map-layers";
import type { BuildingHit, Utrecht3D } from "#lib/utrecht-3d";
import type { Map as MapLibre } from "maplibre-gl";
import { Vector3 } from "three";

/** a shop, restaurant or other point of interest from the base map's tiles */
export interface Poi {
  key: string;
  name: string;
  kind: string;
  lon: number;
  lat: number;
  color: string;
}

interface Pin {
  poi: Poi;
  /** the building it is in. `undefined` while not looked for, `null` when none was found */
  hit: BuildingHit | null | undefined;
  /** the tile generation it last looked in, to look again once more tiles are in */
  lookedAt: number;
}

interface Drawn {
  pin: Pin;
  head: { x: number; y: number };
  foot: { x: number; y: number };
  label?: { x: number; y: number; width: number };
}

/** pins show from this zoom, their names from the next */
const pinZoom = 16;
const labelZoom = 17.5;
/** a pin floats this far over its roof, in meters */
const lift = 3;
/** how long a frame may spend finding buildings, in milliseconds */
const budget = 4;
/** how close to a pin a pointer counts as on it, in css pixels */
const reach = 10;

const font = '500 9px "DM Mono", ui-monospace, monospace';

/**
 * the map's points of interest, each pinned to the building it is in: a dot over the roof with
 * a line down to the street. drawn on a canvas over the map after every frame of the 3D model.
 * a point the model has no building for stays a dot on the ground
 */
export function poiPins(map: MapLibre, model: Utrecht3D, canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  const pins = new Map<string, Pin>();
  let drawn: Array<Drawn> = [];
  let shown = true;
  let hovered: Pin | undefined;
  let selected: Pin | undefined;

  function readPois() {
    const seen = new Set<string>();
    for (const feature of map.querySourceFeatures("openmaptiles", { sourceLayer: "poi" })) {
      const name: unknown = feature.properties["name"];
      const kind: unknown = feature.properties["class"];
      if (
        typeof name !== "string" ||
        typeof kind !== "string" ||
        feature.geometry.type !== "Point"
      ) {
        continue;
      }
      const color = poiColors[kind];
      if (!color) {
        continue;
      }
      const [lon, lat] = feature.geometry.coordinates;
      if (lon === undefined || lat === undefined) {
        continue;
      }
      // a point on the edge of two tiles comes in both
      const key = `${name}@${lon.toFixed(5)},${lat.toFixed(5)}`;
      seen.add(key);
      if (!pins.has(key)) {
        pins.set(key, { poi: { key, name, kind, lon, lat, color }, hit: undefined, lookedAt: -1 });
      }
    }
    for (const [key, pin] of pins) {
      if (!seen.has(key) && pin !== selected) {
        pins.delete(key);
      }
    }
    map.triggerRepaint();
  }

  /** finds buildings for the pins on screen, for as long as a frame allows */
  function bind(width: number, height: number) {
    const start = performance.now();
    const generation = model.generation();
    let more = false;
    for (const pin of pins.values()) {
      if (pin.hit || pin.lookedAt === generation) {
        continue;
      }
      const { x, y } = map.project([pin.poi.lon, pin.poi.lat]);
      if (x < -50 || y < -50 || x > width + 50 || y > height + 50) {
        continue;
      }
      if (performance.now() - start > budget) {
        more = true;
        break;
      }
      pin.hit = model.locate(pin.poi.lon, pin.poi.lat) ?? null;
      pin.lookedAt = generation;
    }
    return more;
  }

  const top = new Vector3();
  const foot = new Vector3();

  function place(pin: Pin): Drawn | undefined {
    if (!pin.hit) {
      const spot = map.project([pin.poi.lon, pin.poi.lat]);
      return { pin, head: spot, foot: spot };
    }
    const { building, roof } = pin.hit;
    top.copy(roof).setZ(roof.z + lift);
    foot.copy(roof).setZ(building.ground);
    const head = model.project(top);
    const base = model.project(foot);
    return head && base ? { pin, head, foot: base } : undefined;
  }

  function draw() {
    if (!context) {
      return;
    }
    const ratio = devicePixelRatio;
    const { clientWidth: width, clientHeight: height } = canvas;
    if (
      canvas.width !== Math.round(width * ratio) ||
      canvas.height !== Math.round(height * ratio)
    ) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    drawn = [];

    const zoom = map.getZoom();
    if (!shown || zoom < pinZoom) {
      return;
    }

    if (bind(width, height)) {
      map.triggerRepaint();
    }

    for (const pin of pins.values()) {
      const spot = place(pin);
      if (spot && spot.head.x > -20 && spot.head.y > -20 && spot.head.x < width + 20) {
        drawn.push(spot);
      }
    }

    // far pins first, so near ones are drawn over them
    drawn.sort((a, b) => a.foot.y - b.foot.y);
    const radius = zoom < labelZoom ? 2.5 : 3.5;
    const labels = zoom >= labelZoom;
    context.font = font;
    context.textBaseline = "middle";
    const taken: Array<{ x: number; y: number; width: number }> = [];

    for (const spot of drawn) {
      const { pin, head } = spot;
      const active = pin === hovered || pin === selected;
      if (pin.hit) {
        context.globalAlpha = active ? 0.9 : 0.45;
        context.strokeStyle = pin.poi.color;
        context.lineWidth = 1;
        context.beginPath();
        context.moveTo(head.x, head.y);
        context.lineTo(spot.foot.x, spot.foot.y);
        context.stroke();
      }
      context.globalAlpha = 1;
      context.beginPath();
      context.arc(head.x, head.y, active ? radius + 1.5 : radius, 0, Math.PI * 2);
      context.fillStyle = pin.poi.color;
      context.strokeStyle = "#031013";
      context.lineWidth = 1.5;
      context.stroke();
      context.fill();
    }

    if (!labels) {
      return;
    }

    // near pins get their name first; a name that would overlap one already there is left out
    for (const spot of drawn.toReversed()) {
      const { pin, head } = spot;
      const active = pin === hovered || pin === selected;
      const box = {
        x: head.x + radius + 4,
        y: head.y,
        width: context.measureText(pin.poi.name).width,
      };
      const overlaps = taken.some(
        (other) =>
          box.x < other.x + other.width + 4 &&
          other.x < box.x + box.width + 4 &&
          Math.abs(box.y - other.y) < 11,
      );
      if (overlaps && !active) {
        continue;
      }
      taken.push(box);
      spot.label = box;
      context.lineWidth = 3;
      context.strokeStyle = "#031013";
      context.strokeText(pin.poi.name, box.x, box.y);
      context.fillStyle = pin.poi.color;
      context.globalAlpha = active ? 1 : 0.8;
      context.fillText(pin.poi.name, box.x, box.y);
      context.globalAlpha = 1;
    }
  }

  /** the pin under a point on screen: its dot, or its name */
  function pinAt({ x, y }: { x: number; y: number }) {
    let nearest: Drawn | undefined;
    let distance = reach;
    // nearest to the camera wins, and those are drawn last
    for (const spot of drawn.toReversed()) {
      const { head, label } = spot;
      const onLabel =
        label && x >= label.x && x <= label.x + label.width && Math.abs(y - label.y) < 6;
      const away = onLabel ? 0 : Math.hypot(x - head.x, y - head.y);
      if (away < distance) {
        nearest = spot;
        distance = away;
      }
    }
    return nearest?.pin;
  }

  function light() {
    model.highlight((selected ?? hovered)?.hit?.building.id);
    map.triggerRepaint();
  }

  const onIdle = () => readPois();
  const onMove = ({ point }: { point: { x: number; y: number } }) => {
    const pin = pinAt(point);
    if (pin !== hovered) {
      hovered = pin;
      map.getCanvas().style.cursor = pin ? "pointer" : "";
      light();
    }
  };
  const onLeave = () => {
    if (hovered) {
      hovered = undefined;
      light();
    }
  };

  map.on("idle", onIdle);
  map.on("mousemove", onMove);
  map.on("mouseout", onLeave);
  model.onFrame(draw);
  readPois();

  return {
    pinAt,
    /** keeps a pin and its building lit, as while its popup is open */
    select(pin: Pin | undefined) {
      selected = pin;
      light();
    },
    /** where a pin's dot is over the place it stands on, in css pixels */
    rise(pin: Pin) {
      const spot = place(pin);
      return spot ? spot.foot.y - spot.head.y : 0;
    },
    setShown(value: boolean) {
      shown = value;
      if (!value) {
        hovered = undefined;
        selected = undefined;
        model.highlight(undefined);
      }
      map.triggerRepaint();
    },
    stop() {
      map.off("idle", onIdle);
      map.off("mousemove", onMove);
      map.off("mouseout", onLeave);
      model.onFrame(undefined);
      model.highlight(undefined);
    },
  };
}

export type PoiPins = ReturnType<typeof poiPins>;
export type { Pin as PoiPin };
