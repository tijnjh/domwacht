import type { ModelStatus } from "#lib/utrecht-3d";
import { useNow } from "#hooks/use-now";
import {
  addImages,
  addLayers,
  aircraftPoints,
  airPoints,
  animate,
  animatePulse,
  basemapUrl,
  freshMinutes,
  heatPoints,
  incidentPoints,
  layerGroups,
  layerNames,
  parkingPoints,
  placePoints,
  cameraPoints,
  provinceShapes,
  roadPoints,
  readTrafficShape,
  trafficLines,
  selectIncident,
  setPoints,
  showLatestRadar,
  stopPoints,
  trainPoints,
  vehiclePoints,
  waterPoints,
  readWebcam,
  setBasemapLines,
  webcamPoints,
} from "#lib/map-layers";
import { orbitCamera } from "#lib/orbit";
import { panWithTrackpad } from "#lib/trackpad";
import type { LayerName, TrafficShape, WebcamProperties } from "#lib/map-layers";
import { center } from "#lib/region";
import type {
  Aircraft,
  AirQuality,
  Incident,
  LonLat,
  Parking,
  PastIncident,
  RoadEvent,
  Train,
  Vehicle,
  WaterLevel,
  Webcam,
} from "#lib/types";
import { cn } from "cn";
import type { GeoJSONSource, Map as MapLibre, Marker, Popup } from "maplibre-gl";
import { useEffect, useRef, useState } from "react";

// Keep the tip of the tower below the controls, including on short screens.
function frameDom(map: MapLibre) {
  const height = map.getContainer().clientHeight;
  const padding = map.getPadding();
  const available = Math.max(220, height - (padding.top ?? 0) - (padding.bottom ?? 0));
  map.flyTo({
    center: [5.12132, 52.09065],
    zoom: Math.min(16.55, 16.55 + Math.log2(available / 650)),
    pitch: 55,
    bearing: -18,
    duration: 1000,
  });
}

const statusText = {
  loading: "3D laden…",
  ready: "Robau ↗",
  outside: "Buiten 3D-gebied",
  error: "3D niet beschikbaar",
};

/** a place to fly to. without a zoom, close enough to see the streets around it */
export interface Focus extends LonLat {
  zoom?: number;
}

interface CityMapProps {
  threeD: boolean;
  vehicles: Array<Vehicle>;
  trains: Array<Train>;
  incidents: Array<Incident>;
  history: Array<PastIncident>;
  aircraft: Array<Aircraft>;
  roads: Array<RoadEvent>;
  /** the speed at each motorway loop, by its id */
  traffic: Record<string, number>;
  airQuality: Array<AirQuality>;
  parking: Array<Parking>;
  water: Array<WaterLevel>;
  webcams: Array<Webcam>;
  visible: Record<LayerName, boolean>;
  /** where to fly to, and how close. a new object flies again, even to the same place */
  focus: Focus | null;
  /** the address that was searched for, marked on the map */
  pin: LonLat | null;
  position: LonLat | null;
  selectedId: string | null;
  onSelectIncident: (id: string | null) => void;
  /** which panels cover the map, so its center is the middle of what you can see */
  layout: "desktop" | "mobile";
  className?: string;
}

const clickableLayers = [
  "vehicles",
  "trains",
  "incidents",
  "aircraft",
  "roads",
  "traffic",
  "air",
  "parking",
  "water-levels",
  "places",
  "cameras",
  "webcams",
  "poi-dots",
];
const radarRefresh = 5 * 60_000;

/**
 * a webcam's latest image with its title. windy's terms want every image to link to its page
 * there, at its own size or smaller. built as elements, so the title stays text
 */
function webcamPopup({ label, image, width, height, url }: WebcamProperties) {
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.className = "flex flex-col gap-1.5";

  const img = document.createElement("img");
  img.src = image;
  img.alt = label;
  img.width = width;
  img.height = height;
  img.className = "block h-auto w-[min(25rem,70vw)] max-w-full bg-white/5";

  const caption = document.createElement("span");
  caption.textContent = `${label} · windy.com`;

  link.replaceChildren(img, caption);
  return link;
}

export function CityMap({
  threeD,
  vehicles,
  trains,
  incidents,
  history,
  aircraft,
  roads,
  traffic,
  airQuality,
  parking,
  water,
  webcams,
  visible,
  focus,
  pin,
  position,
  selectedId,
  onSelectIncident,
  layout,
  className,
}: CityMapProps) {
  const container = useRef<HTMLDivElement>(null);
  const activeMap = useRef<MapLibre | null>(null);
  const readout = useRef<HTMLDivElement>(null);
  const onSelect = useRef(onSelectIncident);
  /** the province's bounds, to open on. `null` once the map has opened on them */
  const openOn = useRef<[number, number, number, number] | null>(null);
  /** where the motorway stretches are, loaded with the map */
  const trafficShape = useRef<TrafficShape | null>(null);
  const [orbit, setOrbit] = useState(true);
  const [modelStatus, setModelStatus] = useState<ModelStatus>("loading");
  const [map, setMap] = useState<MapLibre>();
  const now = useNow();

  // the map's handlers are bound once, so they call the latest callback through a ref
  useEffect(() => {
    onSelect.current = onSelectIncident;
  }, [onSelectIncident]);

  // maplibre is large and needs a browser, so it loads after the page does
  useEffect(() => {
    let created: MapLibre | undefined;
    let cancelled = false;
    let radarTimer: ReturnType<typeof setInterval> | undefined;
    let popup: Popup | undefined;
    let stopTrackpad: (() => void) | undefined;

    async function create() {
      const [
        { Map, Popup: MapPopup, setWorkerUrl },
        { default: workerUrl },
        { default: stops },
        { default: places },
        { default: cameras },
        { default: province },
        { default: trafficJson },
      ] = await Promise.all([
        import("maplibre-gl"),
        // maplibre finds its worker by a path vite can't follow, so vite bundles it here
        import("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url"),
        // static, so they load with the map instead of from a feed
        import("../lib/ov-stops.gen.json"),
        import("../lib/places.gen.json"),
        import("../lib/cameras.gen.json"),
        import("../lib/province.gen.json"),
        import("../lib/traffic.gen.json"),
      ]);

      setWorkerUrl(workerUrl);

      if (cancelled || !container.current) {
        return;
      }

      const instance = new Map({
        container: container.current,
        style: basemapUrl,
        center,
        zoom: 11.5,
        // the credits are in the page, the panels would cover the control
        attributionControl: false,
      });

      created = instance;
      activeMap.current = instance;
      stopTrackpad = panWithTrackpad(instance, container.current);

      // the icons are drawn first, the layers that use them come after
      async function setUp() {
        await addImages(instance);
        addLayers(instance);
        setPoints(instance, "stops", stopPoints(stops));
        setPoints(instance, "places", placePoints(places));
        setPoints(instance, "cameras", cameraPoints(cameras));

        const { mask, outline, bounds } = provinceShapes(province);
        openOn.current = bounds;
        trafficShape.current = readTrafficShape(trafficJson);
        void instance.getSource<GeoJSONSource>("province-mask")?.setData(mask);
        void instance.getSource<GeoJSONSource>("province-outline")?.setData(outline);

        void showLatestRadar(instance);
        radarTimer = setInterval(() => void showLatestRadar(instance), radarRefresh);
        setMap(instance);
      }

      instance.on("load", () => void setUp());

      // written straight to the element: a re-render per mouse move would cost frames
      instance.on("mousemove", ({ lngLat }) => {
        if (readout.current) {
          readout.current.textContent = `${lngLat.lat.toFixed(5)}N ${lngLat.lng.toFixed(5)}E`;
        }
      });

      instance.on("click", (event) => {
        const [feature] = instance.queryRenderedFeatures(event.point, { layers: clickableLayers });
        popup?.remove();
        popup = undefined;

        if (!feature) {
          onSelect.current(null);
          return;
        }

        // the map's own points of interest have a name and a class instead of a label
        const { name, class: kind } = feature.properties;
        const label: unknown =
          feature.properties["label"] ??
          (typeof name === "string" ? [name, kind].filter(Boolean).join(" · ") : undefined);

        const id: unknown = feature.properties["id"];

        if (feature.layer.id === "incidents" && typeof id === "string") {
          onSelect.current(id);
        }

        const webcam = feature.layer.id === "webcams" && readWebcam(feature.properties);

        if (webcam) {
          popup = new MapPopup({ offset: 12, maxWidth: "none" })
            .setLngLat(event.lngLat)
            .setDOMContent(webcamPopup(webcam))
            .addTo(instance);
          return;
        }

        // set as text, the labels come from scraped pages
        if (typeof label === "string") {
          popup = new MapPopup({ offset: 12 })
            .setLngLat(event.lngLat)
            .setText(label)
            .addTo(instance);
        }
      });

      for (const layer of clickableLayers) {
        instance.on("mouseenter", layer, () => {
          instance.getCanvas().style.cursor = "pointer";
        });

        instance.on("mouseleave", layer, () => {
          instance.getCanvas().style.cursor = "";
        });
      }
    }

    void create();

    return () => {
      cancelled = true;
      stopTrackpad?.();
      clearInterval(radarTimer);
      activeMap.current = null;
      created?.remove();
    };
  }, []);

  // buses, trams and trains move along their paths between polls
  useEffect(
    () => (map ? animate(map, "vehicles", vehicles, vehiclePoints) : undefined),
    [map, vehicles],
  );

  useEffect(() => (map ? animate(map, "trains", trains, trainPoints) : undefined), [map, trains]);

  // the age of an incident changes every second, but redrawing every minute is enough
  const minute = Math.floor(now / 60_000);

  useEffect(() => {
    if (map) {
      setPoints(map, "incidents", incidentPoints(incidents, minute * 60_000));
    }
  }, [map, incidents, minute]);

  // the ripple redraws the whole map every frame, so only while there is one to see
  const pulsing =
    visible.incidents &&
    incidents.some(({ place, time }) => place && minute * 60_000 - time < freshMinutes * 60_000);

  useEffect(() => (map && pulsing ? animatePulse(map) : undefined), [map, pulsing]);

  useEffect(() => {
    if (map) {
      setPoints(map, "aircraft", aircraftPoints(aircraft));
    }
  }, [map, aircraft]);

  // the slower feeds: each redraws only when its data changes
  useEffect(() => {
    if (map) {
      setPoints(map, "roads", roadPoints(roads));
    }
  }, [map, roads]);

  useEffect(() => {
    if (map && trafficShape.current) {
      setPoints(map, "traffic", trafficLines(trafficShape.current, traffic));
    }
  }, [map, traffic]);

  useEffect(() => {
    if (map) {
      setPoints(map, "air", airPoints(airQuality));
    }
  }, [map, airQuality]);

  useEffect(() => {
    if (map) {
      setPoints(map, "parking", parkingPoints(parking));
    }
  }, [map, parking]);

  useEffect(() => {
    if (map) {
      setPoints(map, "water-levels", waterPoints(water));
    }
  }, [map, water]);

  useEffect(() => {
    if (map) {
      setPoints(map, "webcams", webcamPoints(webcams));
    }
  }, [map, webcams]);

  useEffect(() => {
    if (map) {
      setPoints(map, "heatmap", heatPoints(history));
    }
  }, [map, history]);

  useEffect(() => {
    if (map) {
      selectIncident(map, selectedId);
    }
  }, [map, selectedId]);

  useEffect(() => {
    if (!map) {
      return;
    }

    for (const name of layerNames) {
      const visibility = visible[name] ? "visible" : "none";

      for (const layer of layerGroups[name]) {
        if (map.getLayer(layer)) {
          map.setLayoutProperty(layer, "visibility", visibility);
        }
      }
    }

    setBasemapLines(map, !visible.luchtfoto);
  }, [map, visible]);

  // the side panels are 20rem wide. on a phone the top bar has the search under it, and the
  // sheet covers the bottom 46%
  useEffect(() => {
    if (!map || !container.current) {
      return;
    }

    const sheet = Math.round(container.current.clientHeight * 0.46) + 16;

    map.setPadding(
      layout === "desktop"
        ? { top: 80, bottom: 64, left: 344, right: 344 }
        : { top: 112, bottom: sheet, left: 0, right: 0 },
    );

    // the first view is the whole province, between the panels, before the map fades in
    if (openOn.current) {
      map.fitBounds(openOn.current, { padding: 16, duration: 0 });
      openOn.current = null;
    }
  }, [map, layout]);

  useEffect(() => {
    if (!map || !threeD) {
      return undefined;
    }
    const previous = {
      center: map.getCenter(),
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      bearing: map.getBearing(),
    };
    let cancelled = false;
    frameDom(map);
    // Keep live markers visible. Reveal individual points of interest
    // and their names as the camera moves closer to street level.
    map.setLayerZoomRange("poi-dots", 17.5, 24);
    map.setLayerZoomRange("poi-labels", 18, 24);
    map.setPaintProperty("poi-labels", "text-halo-color", "#031013");
    map.setPaintProperty("poi-labels", "text-halo-width", 1.3);
    async function addBuildings(instance: MapLibre) {
      try {
        const { buildings } = await import("#lib/utrecht-3d");
        if (!cancelled) {
          instance.addLayer(buildings(instance, setModelStatus), "traffic");
        }
      } catch {
        if (!cancelled) {
          setModelStatus("error");
        }
      }
    }
    void addBuildings(map);
    return () => {
      cancelled = true;
      if (activeMap.current === map) {
        if (map.getLayer("utrecht-3d")) {
          map.removeLayer("utrecht-3d");
        }
        map.setLayerZoomRange("poi-dots", 14, 24);
        map.setLayerZoomRange("poi-labels", 16, 24);
        map.setPaintProperty("poi-labels", "text-halo-color", undefined);
        map.setPaintProperty("poi-labels", "text-halo-width", undefined);
        setOrbit(true);
        setModelStatus("loading");
        map.easeTo({ ...previous, duration: 600 });
      }
    };
  }, [map, threeD]);

  useEffect(() => {
    if (!map || !threeD || !orbit) {
      return undefined;
    }
    const stop = orbitCamera(map);
    return () => {
      if (activeMap.current === map) {
        stop();
      }
    };
  }, [map, threeD, orbit]);

  // maplibre's fly is interruptible: a new one, or a drag, takes over from where it is
  useEffect(() => {
    if (map && focus) {
      map.flyTo({ center: [focus.lon, focus.lat], zoom: focus.zoom ?? 14 });
    }
  }, [map, focus]);

  useMapPin(map, pin, "search-pin");
  useMapPin(map, position, "location-pin");

  return (
    <div className={cn("bg-void", className)}>
      {/* fades in once the tiles are there, instead of popping in */}
      <div
        ref={container}
        data-ready={map ? "" : undefined}
        className="size-full opacity-0 transition-opacity duration-700 ease-out data-ready:opacity-100"
      />

      {threeD && map && (
        <fieldset
          aria-label="3D-weergave"
          className="absolute top-30 left-1/2 flex -translate-x-1/2 items-center gap-1 glass p-1 text-text shadow-lg lg:top-20"
        >
          <button
            type="button"
            aria-pressed={orbit}
            aria-label="Slepen om te draaien"
            title={
              orbit
                ? "Sleep om te draaien en kantelen · klik om te verschuiven"
                : "Sleep om te verschuiven · klik om te draaien"
            }
            onClick={() => setOrbit((value) => !value)}
            className="h-8 cursor-pointer px-2 label text-text hover:bg-white/10 aria-pressed:bg-glow/15 aria-pressed:text-glow"
          >
            {orbit ? "Draai" : "Schuif"}
          </button>
          <button
            type="button"
            aria-label="Draai links"
            title="Draai links"
            className="size-8 cursor-pointer text-lg hover:bg-white/10 hover:text-glow"
            onClick={() => map.rotateTo(map.getBearing() - 30, { duration: 350 })}
          >
            ↶
          </button>
          <button
            type="button"
            title="Terug naar de Domtoren"
            onClick={() => {
              setOrbit(true);
              frameDom(map);
            }}
            className="flex h-8 cursor-pointer items-center gap-1.5 px-2 label text-glow hover:bg-white/10"
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <circle cx="8" cy="8" r="5" />
              <path d="M8 0v4m0 8v4M0 8h4m8 0h4" />
            </svg>
            Dom
          </button>
          <button
            type="button"
            aria-label="Draai rechts"
            title="Draai rechts"
            className="size-8 cursor-pointer text-lg hover:bg-white/10 hover:text-glow"
            onClick={() => map.rotateTo(map.getBearing() + 30, { duration: 350 })}
          >
            ↷
          </button>
          <a
            className="border-l border-white/20 px-2 text-[10px] whitespace-nowrap text-text hover:text-glow"
            href="/utrecht/credits.txt"
            target="_blank"
            rel="noreferrer"
            title="Utrecht 3D · Robau en databronnen"
          >
            <span aria-live="polite">{statusText[modelStatus]}</span>
          </a>
        </fieldset>
      )}
      <div
        hidden={threeD}
        ref={readout}
        className={cn(
          "pointer-events-none absolute top-20 left-1/2 hidden -translate-x-1/2 label tabular-nums",
          !threeD && "pointer-fine:block",
        )}
      >
        awaiting fix
      </div>
    </div>
  );
}

// DOM markers sit above the 3D buildings and stay mounted between GPS updates.
function useMapPin(map: MapLibre | undefined, point: LonLat | null, className: string) {
  const current = useRef<Marker | undefined>(undefined);
  const latest = useRef(point);
  const visible = point !== null;
  useEffect(() => {
    latest.current = point;
    if (point) {
      current.current?.setLngLat([point.lon, point.lat]);
    }
  }, [point]);
  useEffect(() => {
    if (!map || !visible) {
      return undefined;
    }

    let cancelled = false;

    async function place(on: MapLibre) {
      const { Marker: MapMarker } = await import("maplibre-gl");

      const at = latest.current;
      if (!cancelled && at) {
        const element = document.createElement("div");
        element.className = className;
        element.setAttribute("aria-hidden", "true");
        current.current = new MapMarker({ element }).setLngLat([at.lon, at.lat]).addTo(on);
      }
    }

    void place(map);

    return () => {
      cancelled = true;
      current.current?.remove();
      current.current = undefined;
    };
  }, [map, visible, className]);
}
