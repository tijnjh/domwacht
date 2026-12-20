import { formatDelay } from "#lib/format";
import { addBadgeImage, addMarkerImages, badgeImage, markerImage } from "#lib/map-icons";
import type { IconName } from "#lib/map-icons";
import {
  aircraftColor,
  airQualityColor,
  disciplineColors,
  lateAfter,
  occupancyColor,
  roadColors,
  trafficColor,
  trainColor,
  traumaColor,
  vehicleColors,
  waterColor,
} from "#lib/palette";
import type {
  Aircraft,
  AirQuality,
  Discipline,
  Incident,
  LonLat,
  Parking,
  PastIncident,
  RoadEvent,
  RoadEventKind,
  Train,
  Vehicle,
  WaterLevel,
  Webcam,
} from "#lib/types";
import { positionAt } from "#lib/vehicle-path";
import type { Feature, FeatureCollection, LineString, Point, Polygon, Position } from "geojson";
import type {
  ExpressionSpecification,
  GeoJSONSource,
  Map as MapLibre,
  SymbolLayerSpecification,
} from "maplibre-gl";
// oxlint-disable-next-line import/no-namespace
import * as v from "valibot";

export const basemapUrl = "https://tiles.openfreemap.org/styles/dark";

const font = ["Noto Sans Regular"];

/** text on a filled badge, dark on the color */
const darkText = "#020608";

export const layerNames = [
  "vehicles",
  "trains",
  "incidents",
  "aircraft",
  "roads",
  "air",
  "parking",
  "water",
  "cameras",
  "luchtfoto",
  "radar",
  "heatmap",
  "pois",
] as const;

export type LayerName = (typeof layerNames)[number];

/** the map layers each toggle shows and hides */
export const layerGroups = {
  vehicles: ["vehicles", "vehicle-badges"],
  trains: ["trains"],
  incidents: ["incident-pulse", "incidents", "incident-selected"],
  aircraft: ["aircraft"],
  roads: ["traffic", "roads"],
  air: ["air"],
  parking: ["parking", "parking-labels"],
  water: ["water-levels", "water-level-labels"],
  cameras: ["cameras", "webcams"],
  luchtfoto: ["luchtfoto"],
  radar: ["radar"],
  heatmap: ["heatmap"],
  pois: ["stops", "places", "place-labels"],
} satisfies Record<LayerName, Array<string>>;

/** incidents younger than this pulse on the map */
export const freshMinutes = 15;

/** buses and trams are dots further out, badges with their line number from this zoom */
const badgeZoom = 13;

const disciplineIcons = {
  ambulance: "ambulance",
  brandweer: "flame",
  politie: "shield",
  knrm: "buoy",
  other: "alert",
} satisfies Record<Discipline, IconName>;

const roadIcons = {
  ongeval: "warning",
  file: "car",
  obstakel: "cone",
  afsluiting: "closed",
  werk: "construction",
  brug: "bridge",
  overig: "signpost",
} satisfies Record<RoadEventKind, IconName>;

const placeKinds = {
  station: { icon: "train", color: "#ffb02e", name: "treinstation" },
  tram: { icon: "tram", color: "#e879f9", name: "tramhalte" },
  hospital: { icon: "hospital", color: "#ff3b5c", name: "ziekenhuis" },
  fire: { icon: "extinguisher", color: "#ff7a45", name: "brandweerkazerne" },
  police: { icon: "shield", color: "#3b82f6", name: "politiebureau" },
  ambulance: { icon: "ambulance", color: "#facc15", name: "ambulancepost" },
} satisfies Record<string, { icon: IconName; color: string; name: string }>;

const cameraKinds = {
  toezicht: { color: "#f472b6", name: "toezichtcamera" },
  telling: { color: "#a78bfa", name: "telcamera passanten" },
} satisfies Record<string, { color: string; name: string }>;

const webcamColor = "#38bdf8";

/** the entries of a record, with its key type kept */
const entriesOf = <K extends string, V>(record: Record<K, V>) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- object.entries widens the keys to string
  Object.entries(record) as Array<[K, V]>;

/** every icon and color the map shows, so their images exist before the layers need them */
const markers: Array<[IconName, string]> = [
  ...entriesOf(disciplineIcons).map(([discipline, icon]): [IconName, string] => [
    icon,
    disciplineColors[discipline],
  ]),
  ...entriesOf(roadIcons).map(([kind, icon]): [IconName, string] => [icon, roadColors[kind]]),
  ...[1, 4, 7, 9, 11].map((index): [IconName, string] => ["wind", airQualityColor(index)]),
  ...[0, 0.2, 1].flatMap((share): Array<[IconName, string]> => [
    ["bike", occupancyColor(share, 1)],
    ["parking", occupancyColor(share, 1)],
  ]),
  ["waves", waterColor],
  ...Object.values(placeKinds).map(({ icon, color }): [IconName, string] => [icon, color]),
  ...Object.values(cameraKinds).map(({ color }): [IconName, string] => ["cctv", color]),
  ["webcam", webcamColor],
];

/** the color in `colors` for the value of `property` of a feature */
const colorBy = (property: string, colors: Record<string, string>): ExpressionSpecification => [
  "to-color",
  ["get", ["get", property], ["literal", colors]],
  "#ffffff",
];

/** markers grow as you zoom in, to their full size at zoom 14 */
const markerSize: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], 9, 0.6, 14, 1];

function points<T>(
  items: Array<T>,
  placeOf: (item: T) => LonLat,
  properties: (item: T) => Record<string, string | number>,
): FeatureCollection<Point> {
  return {
    type: "FeatureCollection",
    features: items.map((item) => {
      const { lon, lat } = placeOf(item);
      return {
        type: "Feature",
        geometry: { type: "Point", coordinates: [lon, lat] },
        // `label` is the text of the popup a click opens
        properties: properties(item),
      };
    }),
  };
}

/** the vehicles where they are at `now`. the map redraws them a few times a second */
export const vehiclePoints = (vehicles: Array<Vehicle>, now: number) =>
  points(
    vehicles,
    (vehicle) => positionAt(vehicle.path, now),
    (vehicle) => {
      const color = vehicleColors[vehicle.kind];
      const late = vehicle.delay !== null && vehicle.delay >= lateAfter;

      return {
        line: vehicle.line,
        kind: vehicle.kind,
        late: late ? 1 : 0,
        estimated: vehicle.estimated ? 1 : 0,
        // without gps the place is a guess, so the badge is hollow
        badge: badgeImage(color, !vehicle.estimated, late),
        textColor: vehicle.estimated ? color : darkText,
        label: [
          `${vehicle.kind} ${vehicle.line}`,
          vehicle.operator,
          vehicle.delay === null ? "no realtime delay" : formatDelay(vehicle.delay),
          vehicle.estimated ? "no gps, placed by its stop times" : "gps",
        ].join(" · "),
      };
    },
  );

/** the trains where they are at `now`, on along their track */
export const trainPoints = (trains: Array<Train>, now: number) =>
  points(
    trains,
    (train) => positionAt(train.path, now),
    (train) => ({
      text: `${train.type} ${train.number}`.trim(),
      badge: badgeImage(trainColor, true, false),
      label: `trein ${train.number} · ${train.type} · ${Math.round(train.speed)} km/u`,
    }),
  );

export const incidentPoints = (incidents: Array<Incident>, now: number) =>
  points(
    incidents.flatMap(({ place, ...incident }) => (place ? [{ ...incident, place }] : [])),
    ({ place }) => place,
    (incident) => ({
      id: incident.id,
      discipline: incident.discipline,
      icon: markerImage(
        disciplineIcons[incident.discipline],
        disciplineColors[incident.discipline],
      ),
      priority: incident.priority ?? 3,
      ageMinutes: (now - incident.time) / 60_000,
      label: incident.message,
    }),
  );

export const aircraftPoints = (aircraft: Array<Aircraft>) =>
  points(
    aircraft,
    (plane) => plane,
    (plane) => ({
      callsign: plane.callsign,
      heading: plane.heading,
      // trauma helicopters stand out, other helicopters are drawn bigger than planes
      color: plane.trauma ? traumaColor : aircraftColor,
      size: plane.helicopter ? 0.7 : 0.5,
      label: [
        plane.trauma ? "traumaheli" : plane.helicopter ? "helikopter" : "",
        plane.callsign,
        plane.type,
        `${plane.altitude} ft`,
        `${Math.round(plane.speed)} kt`,
      ]
        .filter(Boolean)
        .join(" · "),
    }),
  );

const trafficShape = v.object({
  sites: v.record(v.string(), v.tuple([v.number(), v.number()])),
  links: v.array(v.tuple([v.string(), v.string(), v.string()])),
});

export type TrafficShape = v.InferOutput<typeof trafficShape>;

/** the motorway stretches between the loops of traffic.gen.json (made by `pnpm traffic`) */
export const readTrafficShape = (json: unknown) => v.parse(trafficShape, json);

/**
 * each stretch in the color of its speed, the mean of the loops at its ends that measured one.
 * a stretch without a speed is left out, like the route planners do
 */
export function trafficLines({ sites, links }: TrafficShape, speeds: Record<string, number>) {
  const features: Array<Feature<LineString>> = [];

  for (const [from, to, road] of links) {
    const start = sites[from];
    const end = sites[to];
    const measured = [speeds[from], speeds[to]].filter((speed) => speed !== undefined);

    if (start && end && measured.length > 0) {
      const speed = Math.round(measured.reduce((sum, each) => sum + each, 0) / measured.length);

      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: [start, end] },
        properties: { color: trafficColor(speed), label: `${road} · ${speed} km/u` },
      });
    }
  }

  return { type: "FeatureCollection", features } satisfies FeatureCollection<LineString>;
}

export const roadPoints = (events: Array<RoadEvent>) =>
  points(
    events,
    (event) => event,
    (event) => ({
      icon: markerImage(roadIcons[event.kind], roadColors[event.kind]),
      label: `${event.kind} · ${event.description}`,
    }),
  );

export const airPoints = (stations: Array<AirQuality>) =>
  points(
    stations,
    (station) => station,
    (station) => ({
      icon: markerImage("wind", airQualityColor(station.index)),
      label: `luchtkwaliteit ${station.index}/11 · ${station.name}`,
    }),
  );

export const parkingPoints = (parkings: Array<Parking>) =>
  points(
    parkings,
    (parking) => parking,
    (parking) => {
      const color = occupancyColor(parking.free, parking.capacity);
      return {
        icon: markerImage(parking.kind === "fiets" ? "bike" : "parking", color),
        color,
        free: String(parking.free),
        label: `${parking.kind === "fiets" ? "fietsenstalling" : "parkeergarage"} ${parking.name} · ${parking.free} van ${parking.capacity} vrij`,
      };
    },
  );

export const waterPoints = (levels: Array<WaterLevel>) =>
  points(
    levels,
    (level) => level,
    (level) => ({
      icon: markerImage("waves", waterColor),
      level: `${level.level} cm`,
      label: `waterstand ${level.name} · ${level.level} cm t.o.v. NAP`,
    }),
  );

/** the archived incidents, weighted by how urgent they were */
export const heatPoints = (incidents: Array<PastIncident>) =>
  points(
    incidents,
    (incident) => incident,
    (incident) => ({ weight: 4 - Math.min(incident.priority, 3) }),
  );

const placeList = v.array(
  v.tuple([
    v.picklist(["station", "tram", "hospital", "fire", "police", "ambulance"]),
    v.string(),
    v.number(),
    v.number(),
  ]),
);

/** the stations and emergency services from places.gen.json, made by `pnpm places` */
export function placePoints(json: unknown) {
  return points(
    v.parse(placeList, json),
    ([, , lon, lat]) => ({ lon, lat }),
    ([kind, name]) => {
      const { icon, color, name: kindName } = placeKinds[kind];
      return {
        icon: markerImage(icon, color),
        color,
        name,
        label: name ? `${kindName} · ${name}` : kindName,
      };
    },
  );
}

const cameraList = v.array(
  v.tuple([
    v.picklist(["toezicht", "telling"]),
    v.string(),
    v.picklist([0, 1]),
    v.number(),
    v.number(),
  ]),
);

/** the city's street cameras from cameras.gen.json, made by `pnpm cameras` */
export function cameraPoints(json: unknown) {
  return points(
    v.parse(cameraList, json),
    ([, , , lon, lat]) => ({ lon, lat }),
    ([kind, name, temporary]) => {
      const { color, name: kindName } = cameraKinds[kind];
      return {
        icon: markerImage("cctv", color),
        label: `${kindName}${temporary ? " (tijdelijk)" : ""} · ${name}`,
      };
    },
  );
}

/** the live webcams. a click shows the image, see the popup in city-map */
export const webcamPoints = (webcams: Array<Webcam>) =>
  points(
    webcams,
    (webcam) => webcam,
    (webcam) => ({
      icon: markerImage("webcam", webcamColor),
      label: `webcam ${webcam.title}`,
      image: webcam.image,
      width: webcam.width,
      height: webcam.height,
      url: webcam.url,
    }),
  );

const webcamProperties = v.object({
  label: v.string(),
  image: v.string(),
  width: v.number(),
  height: v.number(),
  url: v.string(),
});

export type WebcamProperties = v.InferOutput<typeof webcamProperties>;

/** the properties of a clicked webcam, `undefined` when they aren't one's */
export function readWebcam(properties: unknown) {
  const parsed = v.safeParse(webcamProperties, properties);
  return parsed.success ? parsed.output : undefined;
}

/** every ov stop in the region, from ov-stops.gen.json */
export function stopPoints(json: unknown) {
  const stops = v.parse(v.record(v.string(), v.tuple([v.number(), v.number()])), json);
  return points(
    Object.values(stops),
    ([lon, lat]) => ({ lon, lat }),
    () => ({}),
  );
}

// the map's own points of interest by kind. the rest (benches, bollards, bins) stays hidden
const poiCategories = {
  "#ffb02e": [
    "shop",
    "grocery",
    "clothing_store",
    "bakery",
    "butcher",
    "alcohol_shop",
    "bicycle",
    "hairdresser",
    "florist",
    "jewelry",
    "shoe_shop",
    "furniture",
    "toys",
    "car",
  ],
  "#e879f9": ["restaurant", "cafe", "fast_food", "bar", "beer", "ice_cream", "pub"],
  "#ff6b81": ["hospital", "doctors", "dentist", "pharmacy", "veterinary", "fire_station", "police"],
  "#7dd3fc": [
    "library",
    "art_gallery",
    "museum",
    "theatre",
    "cinema",
    "music",
    "place_of_worship",
    "castle",
    "attraction",
    "town_hall",
  ],
  "#a3e635": ["school", "college", "kindergarten"],
};

/** the color of each kind of point of interest shown, by its class */
export const poiColors: Record<string, string> = Object.fromEntries(
  Object.entries(poiCategories).flatMap(([color, classes]) =>
    classes.map((poiClass) => [poiClass, color]),
  ),
);

/** a symbol layer that draws the marker image in each feature's `icon` */
const markerLayout: NonNullable<SymbolLayerSpecification["layout"]> = {
  "icon-image": ["get", "icon"],
  "icon-size": markerSize,
  "icon-allow-overlap": true,
};

/** the map's own points of interest, stops and places, under the live data */
function addPoiLayers(map: MapLibre) {
  map.addLayer({
    id: "stops",
    type: "circle",
    source: "stops",
    minzoom: 11,
    paint: {
      "circle-color": "#2ef2e0",
      "circle-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0.25, 15, 0.5],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 0.8, 15, 2.5],
    },
  });

  map.addLayer({
    id: "places",
    type: "symbol",
    source: "places",
    minzoom: 9,
    // 321 of them: they make room for each other, unlike the live data
    layout: { "icon-image": ["get", "icon"], "icon-size": markerSize },
  });

  map.addLayer({
    id: "place-labels",
    type: "symbol",
    source: "places",
    minzoom: 13,
    layout: {
      "text-field": ["get", "name"],
      "text-font": font,
      "text-size": 10,
      "text-anchor": "left",
      "text-offset": [1.3, 0],
      "text-optional": true,
    },
    paint: { "text-color": ["to-color", ["get", "color"]], "text-opacity": 0.8 },
  });
}

/** twice the area enclosed by `ring`, positive when it runs counterclockwise */
function signedArea(ring: Array<Position>) {
  let area = 0;

  for (const [index, [x1 = 0, y1 = 0] = []] of ring.entries()) {
    const [x2 = 0, y2 = 0] = ring[(index + 1) % ring.length] ?? [];
    area += x1 * y2 - x2 * y1;
  }

  return area;
}

/**
 * the province border from province.gen.json (made by `pnpm province`): an outline, and a mask
 * that covers the world except the province. maplibre tells holes from their winding, so the
 * holes run the other way around than the outer ring
 */
export function provinceShapes(json: unknown) {
  const rings: Array<Array<Position>> = v.parse(
    v.array(v.array(v.tuple([v.number(), v.number()]))),
    json,
  );

  const world: Array<Position> = [
    [-180, -85],
    [180, -85],
    [180, 85],
    [-180, 85],
    [-180, -85],
  ];

  const holes = rings.map((ring) =>
    Math.sign(signedArea(ring)) === Math.sign(signedArea(world)) ? ring.toReversed() : ring,
  );

  const mask: Feature<Polygon> = {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [world, ...holes] },
    properties: {},
  };

  const corners = rings.flat();
  const lons = corners.map(([lon = 0]) => lon);
  const lats = corners.map(([, lat = 0]) => lat);

  /** west, south, east, north, so the map can open on the whole province */
  const bounds: [number, number, number, number] = [
    Math.min(...lons),
    Math.min(...lats),
    Math.max(...lons),
    Math.max(...lats),
  ];

  const outline: FeatureCollection<LineString> = {
    type: "FeatureCollection",
    features: rings.map((ring) => ({
      type: "Feature",
      geometry: { type: "LineString", coordinates: ring },
      properties: {},
    })),
  };

  return { mask, outline, bounds };
}

/** the dimmed outside and the glowing border of the province, right above the basemap */
function addProvinceLayers(map: MapLibre) {
  map.addSource("province-mask", { type: "geojson", data: empty });
  map.addSource("province-outline", { type: "geojson", data: empty });

  map.addLayer({
    id: "province-mask",
    type: "fill",
    source: "province-mask",
    paint: { "fill-color": "#010406", "fill-opacity": 0.5 },
  });

  map.addLayer({
    id: "province-glow",
    type: "line",
    source: "province-outline",
    layout: { "line-join": "round" },
    paint: {
      "line-color": "#c4f542",
      "line-opacity": 0.25,
      "line-width": ["interpolate", ["linear"], ["zoom"], 8, 4, 14, 10],
      "line-blur": ["interpolate", ["linear"], ["zoom"], 8, 3, 14, 8],
    },
  });

  map.addLayer({
    id: "province-line",
    type: "line",
    source: "province-outline",
    layout: { "line-join": "round" },
    paint: {
      "line-color": "#c4f542",
      "line-opacity": 0.85,
      "line-width": ["interpolate", ["linear"], ["zoom"], 8, 1, 14, 1.75],
    },
  });
}

/** a chevron pointing up, as a signed distance field so the layer can color it */
function planeIcon(size: number) {
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext("2d");

  if (!context) {
    throw new Error("no 2d canvas context");
  }

  context.fillStyle = "#fff";
  context.beginPath();
  context.moveTo(size / 2, 1);
  context.lineTo(size - 2, size - 2);
  context.lineTo(size / 2, size * 0.7);
  context.lineTo(2, size - 2);
  context.closePath();
  context.fill();

  return context.getImageData(0, 0, size, size);
}

const empty: FeatureCollection = { type: "FeatureCollection", features: [] };

/** draws the images the layers use. they must exist before the layers, or maplibre warns */
export async function addImages(map: MapLibre) {
  map.addImage("plane", planeIcon(32), { sdf: true });

  for (const color of Object.values(vehicleColors)) {
    for (const filled of [true, false]) {
      for (const late of [true, false]) {
        addBadgeImage(map, color, filled, late);
      }
    }
  }

  addBadgeImage(map, trainColor, true, false);
  await addMarkerImages(map, markers);
}

/**
 * pdok's aerial photo of the netherlands, this year's, about 8 cm a pixel in the cities. over
 * the basemap's land, water and buildings, under its roads and names, and a little darker, so
 * the data on top stays readable. it starts hidden, so no tile loads until it is switched on
 */
function addLuchtfoto(map: MapLibre) {
  map.addSource("luchtfoto", {
    type: "raster",
    tiles: [
      "https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/{z}/{x}/{y}.jpeg",
    ],
    tileSize: 256,
    maxzoom: 19,
    // only the netherlands has tiles
    bounds: [3.2, 50.7, 7.3, 53.6],
  });

  map.addLayer(
    {
      id: "luchtfoto",
      type: "raster",
      source: "luchtfoto",
      layout: { visibility: "none" },
      paint: { "raster-brightness-max": 0.7, "raster-saturation": -0.15 },
    },
    "aeroway-taxiway",
  );
}

/** the basemap's road and airfield lines. the aerial photo shows the real ones */
const basemapLines = /^(highway_|aeroway-|road_)/;

/** hides the basemap's road lines while the aerial photo shows, the names stay */
export function setBasemapLines(map: MapLibre, shown: boolean) {
  for (const layer of map.getStyle().layers) {
    if (layer.type === "line" && basemapLines.test(layer.id)) {
      map.setLayoutProperty(layer.id, "visibility", shown ? "visible" : "none");
    }
  }
}

/** adds the sources and layers. they start empty, `setPoints` fills them */
export function addLayers(map: MapLibre) {
  // darker, cooler water and buildings, so the data stands out
  map.setPaintProperty("background", "background-color", "#020608");
  map.setPaintProperty("water", "fill-color", "#04161c");
  map.setPaintProperty("building", "fill-color", "#0a1a1e");

  addLuchtfoto(map);
  addProvinceLayers(map);

  for (const source of [
    "vehicles",
    "trains",
    "incidents",
    "aircraft",
    "roads",
    "traffic",
    "air",
    "parking",
    "water-levels",
    "heatmap",
    "stops",
    "places",
    "cameras",
    "webcams",
  ]) {
    map.addSource(source, { type: "geojson", data: empty });
  }

  // the motorways in the colors of their speed, on the basemap's roads and under all the rest.
  // each carriageway to the right of the way it drives, as in the netherlands
  map.addLayer({
    id: "traffic",
    type: "line",
    source: "traffic",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": ["to-color", ["get", "color"]],
      "line-width": ["interpolate", ["linear"], ["zoom"], 8, 1.5, 12, 3, 16, 6],
      "line-offset": ["interpolate", ["linear"], ["zoom"], 8, 1, 12, 2, 16, 5],
      "line-opacity": 0.9,
    },
  });

  addPoiLayers(map);

  // a week of p2000 as heat, under everything else
  map.addLayer({
    id: "heatmap",
    type: "heatmap",
    source: "heatmap",
    layout: { visibility: "none" },
    paint: {
      "heatmap-weight": ["get", "weight"],
      "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 9, 12, 14, 36],
      "heatmap-intensity": 0.7,
      "heatmap-opacity": 0.6,
      "heatmap-color": [
        "interpolate",
        ["linear"],
        ["heatmap-density"],
        0,
        "rgba(0,0,0,0)",
        0.3,
        "#3b2a6b",
        0.6,
        "#ff3b5c",
        1,
        "#ffd54f",
      ],
    },
  });

  // not "water": the basemap has a layer with that name
  map.addLayer({
    id: "water-levels",
    type: "symbol",
    source: "water-levels",
    layout: markerLayout,
  });

  map.addLayer({
    id: "water-level-labels",
    type: "symbol",
    source: "water-levels",
    minzoom: 11,
    layout: {
      "text-field": ["get", "level"],
      "text-font": font,
      "text-size": 10,
      "text-offset": [0, 1.5],
    },
    paint: { "text-color": waterColor },
  });

  // all in the city, close together in the centre, so they show from the city's scale
  map.addLayer({
    id: "cameras",
    type: "symbol",
    source: "cameras",
    minzoom: 12,
    layout: markerLayout,
  });

  // a handful across the province, so at every zoom
  map.addLayer({ id: "webcams", type: "symbol", source: "webcams", layout: markerLayout });

  map.addLayer({ id: "air", type: "symbol", source: "air", layout: markerLayout });

  map.addLayer({
    id: "parking",
    type: "symbol",
    source: "parking",
    minzoom: 11,
    layout: markerLayout,
  });

  map.addLayer({
    id: "parking-labels",
    type: "symbol",
    source: "parking",
    minzoom: 14,
    layout: {
      "text-field": ["get", "free"],
      "text-font": font,
      "text-size": 9,
      "text-offset": [0, 1.5],
    },
    paint: { "text-color": ["to-color", ["get", "color"]] },
  });

  map.addLayer({ id: "roads", type: "symbol", source: "roads", layout: markerLayout });

  // further out a badge per bus would be a wall of numbers, so they are dots
  map.addLayer({
    id: "vehicles",
    type: "circle",
    source: "vehicles",
    maxzoom: badgeZoom,
    paint: {
      "circle-color": colorBy("kind", vehicleColors),
      "circle-opacity": ["case", ["==", ["get", "estimated"], 1], 0, 1],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 1.5, 13, 4],
      "circle-stroke-width": [
        "case",
        ["==", ["get", "late"], 1],
        1.5,
        ["==", ["get", "estimated"], 1],
        1,
        0,
      ],
      "circle-stroke-color": [
        "case",
        ["==", ["get", "late"], 1],
        "#ff3b5c",
        colorBy("kind", vehicleColors),
      ],
    },
  });

  map.addLayer({
    id: "vehicle-badges",
    type: "symbol",
    source: "vehicles",
    minzoom: badgeZoom,
    layout: {
      "icon-image": ["get", "badge"],
      "icon-text-fit": "both",
      "icon-text-fit-padding": [1, 3, 1, 3],
      "icon-allow-overlap": true,
      "text-allow-overlap": true,
      "text-field": ["get", "line"],
      "text-font": font,
      "text-size": 10,
    },
    paint: { "text-color": ["to-color", ["get", "textColor"]] },
  });

  map.addLayer({
    id: "trains",
    type: "symbol",
    source: "trains",
    layout: {
      "icon-image": ["get", "badge"],
      "icon-text-fit": "both",
      "icon-text-fit-padding": [1, 3, 1, 3],
      "icon-allow-overlap": true,
      "text-allow-overlap": true,
      "text-field": ["get", "text"],
      "text-font": font,
      "text-size": ["interpolate", ["linear"], ["zoom"], 9, 8, 14, 10],
    },
    paint: { "text-color": darkText },
  });

  map.addLayer({
    id: "incident-pulse",
    type: "circle",
    source: "incidents",
    filter: ["<", ["get", "ageMinutes"], freshMinutes],
    paint: {
      "circle-color": "transparent",
      "circle-stroke-color": colorBy("discipline", disciplineColors),
      "circle-stroke-width": 1.5,
    },
  });

  map.addLayer({
    id: "incidents",
    type: "symbol",
    source: "incidents",
    layout: {
      "icon-image": ["get", "icon"],
      // priority 1 is drawn biggest
      "icon-size": [
        "interpolate",
        ["linear"],
        ["zoom"],
        9,
        ["match", ["get", "priority"], 1, 0.8, 0.65],
        14,
        ["match", ["get", "priority"], 1, 1.2, 1],
      ],
      "icon-allow-overlap": true,
      // the most urgent on top
      "symbol-sort-key": ["-", 0, ["get", "priority"]],
    },
    // older incidents fade out over two hours
    paint: {
      "icon-opacity": ["interpolate", ["linear"], ["get", "ageMinutes"], 0, 1, 120, 0.35],
    },
  });

  // a square around the incident picked in the list or on the map
  map.addLayer({
    id: "incident-selected",
    type: "circle",
    source: "incidents",
    filter: ["==", ["get", "id"], ""],
    paint: {
      "circle-color": "transparent",
      "circle-radius": 17,
      "circle-stroke-color": "#c4f542",
      "circle-stroke-width": 1.5,
    },
  });

  map.addLayer({
    id: "aircraft",
    type: "symbol",
    source: "aircraft",
    layout: {
      "icon-image": "plane",
      "icon-size": ["get", "size"],
      "icon-rotate": ["get", "heading"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "text-field": ["get", "callsign"],
      "text-font": font,
      "text-size": 9,
      "text-offset": [0, 1.4],
      "text-optional": true,
    },
    paint: {
      "icon-color": ["to-color", ["get", "color"]],
      "text-color": ["to-color", ["get", "color"]],
    },
  });
}

/** rings the incident with `id`, or none */
export function selectIncident(map: MapLibre, id: string | null) {
  map.setFilter("incident-selected", ["==", ["get", "id"], id ?? ""]);
}

export function setPoints(map: MapLibre, source: string, data: FeatureCollection) {
  void map.getSource<GeoJSONSource>(source)?.setData(data);
}

/**
 * moves the items of `source` along their paths a few times a second, buses and trams or
 * trains. returns a function that stops it
 */
export function animate<T>(
  map: MapLibre,
  source: string,
  items: Array<T>,
  toPoints: (items: Array<T>, now: number) => FeatureCollection,
) {
  const draw = () => setPoints(map, source, toPoints(items, Date.now()));
  draw();
  const timer = setInterval(draw, 250);

  return () => clearInterval(timer);
}

/** makes fresh incidents ripple. returns a function that stops it */
export function animatePulse(map: MapLibre) {
  let frame = 0;

  const draw = (time: number) => {
    const progress = (time % 1800) / 1800;
    map.setPaintProperty("incident-pulse", "circle-radius", 10 + progress * 22);
    map.setPaintProperty("incident-pulse", "circle-stroke-opacity", 1 - progress);
    frame = requestAnimationFrame(draw);
  };

  frame = requestAnimationFrame(draw);

  return () => cancelAnimationFrame(frame);
}

const rainViewerIndex = v.object({
  host: v.string(),
  radar: v.object({ past: v.array(v.object({ path: v.string() })) }),
});

/** shows the latest rain radar frame of rainviewer, under the data layers */
export async function showLatestRadar(map: MapLibre) {
  const response = await fetch("https://api.rainviewer.com/public/weather-maps.json");
  if (!response.ok) {
    return;
  }

  const { host, radar } = v.parse(rainViewerIndex, await response.json());
  const frame = radar.past.at(-1);

  if (!frame) {
    return;
  }

  // the free tiles stop at zoom 7, the map stretches them beyond that
  const tiles = [`${host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`];

  if (map.getSource("radar")) {
    map.removeLayer("radar");
    map.removeSource("radar");
  }

  map.addSource("radar", { type: "raster", tiles, tileSize: 256, maxzoom: 7 });
  map.addLayer(
    { id: "radar", type: "raster", source: "radar", paint: { "raster-opacity": 0.32 } },
    "vehicles",
  );
}
