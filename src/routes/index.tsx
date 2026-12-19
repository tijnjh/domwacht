import { LocationButton } from "#components/location-button";
import { AddressSearch } from "#components/address-search";
import { CityMap } from "#components/city-map";
import type { Focus } from "#components/city-map";
import { CityReadout } from "#components/city-readout";
import { EnvironmentReadout } from "#components/environment-readout";
import { FeedStatus } from "#components/feed-status";
import { GlassPanel } from "#components/glass-panel";
import { HistoryStrip } from "#components/history-strip";
import { IncidentList } from "#components/incident-list";
import { LayerDock } from "#components/layer-dock";
import { NewsList } from "#components/news-list";
import { RoadList } from "#components/road-list";
import { SheetTabs } from "#components/sheet-tabs";
import { Counter, TopBar } from "#components/top-bar";
import { TransitStats } from "#components/transit-stats";
import { useMediaQuery } from "#hooks/use-media-query";
import { useNow } from "#hooks/use-now";
import { pending, usePoll } from "#hooks/use-poll";
import { linksFor } from "#lib/correlate";
import {
  fetchAircraft,
  fetchAirQuality,
  fetchEnergy,
  fetchHistory,
  fetchIncidents,
  fetchNews,
  fetchParking,
  fetchRoads,
  fetchTraffic,
  fetchTrains,
  fetchVehicles,
  fetchWarnings,
  fetchWater,
  fetchWebcams,
  fetchWeather,
} from "#lib/feeds.functions";
import { visibleLayersAtom } from "#lib/visible-layers";
import { layerNames } from "#lib/map-layers";
import type { Address, Energy, Incident, LonLat, Snapshot } from "#lib/types";
import { createFileRoute } from "@tanstack/react-router";
import { cn } from "cn";
import type { CSSProperties, ReactNode } from "react";
import { useAtom } from "jotai";
import { useCallback, useEffect, useState } from "react";

/** a feed that couldn't load */
const offline = <T,>(data: T): Snapshot<T> => ({ data, updatedAt: 0, failing: true });

export const Route = createFileRoute("/")({
  // the page is all clocks and ages, which would differ between the worker and the browser.
  // only the first data loads on the server
  ssr: "data-only",
  // the feeds you see first load with the page. the rest arrive right after, so a slow one
  // (27 car parks to ask) doesn't hold up the page. a feed that is down starts empty
  loader: async () => {
    const [vehicles, incidents, news, aircraft, weather] = await Promise.all([
      fetchVehicles().catch(() => offline([])),
      fetchIncidents().catch(() => offline([])),
      fetchNews().catch(() => offline([])),
      fetchAircraft().catch(() => offline([])),
      fetchWeather().catch(() => offline(null)),
    ]);

    return { vehicles, incidents, news, aircraft, weather };
  },
  component: Dashboard,
});

const systemTabs = ["ov", "weg", "weer", "stad"] as const;
type SystemTab = (typeof systemTabs)[number];

const sheetTabs = ["p2000", "ov", "weg", "weer", "stad", "nieuws"] as const;
type SheetTab = (typeof sheetTabs)[number];

const noEnergy: Energy = { prices: [] };

/** where a panel enters from and when, see `materialize` in style.css */
const enter = (from: string, delay: number): CSSProperties => ({
  "--enter": from,
  "--delay": `${delay}ms`,
});

const minute = 60_000;

function Dashboard() {
  const [threeD, setThreeD] = useState(false);
  const initial = Route.useLoaderData();
  const isDesktop = useMediaQuery("(min-width: 64rem)");
  const now = useNow();

  const vehicles = usePoll(fetchVehicles, 15_000, initial.vehicles);
  const incidents = usePoll(fetchIncidents, 20_000, initial.incidents);
  const news = usePoll(fetchNews, minute, initial.news);
  const aircraft = usePoll(fetchAircraft, 10_000, initial.aircraft);
  const weather = usePoll(fetchWeather, 5 * minute, initial.weather);
  const trains = usePoll(fetchTrains, 20_000, pending([]));
  const history = usePoll(fetchHistory, 5 * minute, pending([]));
  const warnings = usePoll(fetchWarnings, 10 * minute, pending([]));
  const roads = usePoll(fetchRoads, 2 * minute, pending([]));
  const traffic = usePoll(fetchTraffic, minute, pending({}));
  const airQuality = usePoll(fetchAirQuality, 15 * minute, pending([]));
  const parking = usePoll(fetchParking, 2 * minute, pending([]));
  const water = usePoll(fetchWater, 10 * minute, pending([]));
  const webcams = usePoll(fetchWebcams, 4 * minute, pending([]));
  const energy = usePoll(fetchEnergy, 15 * minute, pending(noEnergy));

  // rows that are there on load came in with the page. only later ones animate in
  const [initialIncidentIds] = useState(
    () => new Set(initial.incidents.data.map((incident) => incident.id)),
  );
  const [initialNewsIds] = useState(() => new Set(initial.news.data.map((item) => item.id)));

  const [visible, setVisible] = useAtom(visibleLayersAtom);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [position, setPosition] = useState<LonLat | null>(null);
  const centerPosition = useCallback((point: LonLat) => setFocus({ ...point, zoom: 17 }), []);
  const [pin, setPin] = useState<LonLat | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [systemTab, setSystemTab] = useState<SystemTab>("ov");
  const [sheetTab, setSheetTab] = useState<SheetTab>("p2000");
  // on a phone, tapping the open tab again folds the sheet away for the whole map
  const [sheetOpen, setSheetOpen] = useState(true);

  const pickSheetTab = (tab: SheetTab) => {
    setSheetOpen(!sheetOpen || tab !== sheetTab);
    setSheetTab(tab);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedId(null);
      }
    };

    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  }, []);

  const context = {
    vehicles: vehicles.data,
    roads: roads.data,
    aircraft: aircraft.data,
    news: news.data,
    now,
  };

  const links = new Map(
    incidents.data.map((incident) => [incident.id, linksFor(incident, context)]),
  );

  const linkCount = [...links.values()].reduce((sum, list) => sum + list.length, 0);
  const estimated = vehicles.data.filter((vehicle) => vehicle.estimated).length;

  function pickFromList(incident: Incident) {
    setSelectedId(incident.id);

    if (incident.place) {
      setFocus({ lon: incident.place.lon, lat: incident.place.lat });
    }
  }

  // picked on the map: the list shows it, on a phone by switching to its tab
  function pickOnMap(id: string | null) {
    setSelectedId(id);

    if (id) {
      setSheetTab("p2000");
    }
  }

  const flyTo = (place: LonLat) => setFocus({ lon: place.lon, lat: place.lat });

  // an address is a front door, a street a few blocks, a town the whole of it
  const searchZoom = { adres: 18, weg: 16.5, woonplaats: 13 } satisfies Record<
    Address["kind"],
    number
  >;

  function showAddress(address: Address) {
    setFocus({ lon: address.lon, lat: address.lat, zoom: searchZoom[address.kind] });
    setPin({ lon: address.lon, lat: address.lat });
  }

  const views = {
    p2000: (
      <IncidentList
        incidents={incidents.data}
        initialIds={initialIncidentIds}
        selectedId={selectedId}
        onSelect={pickFromList}
        links={links}
      />
    ),
    ov: <TransitStats vehicles={vehicles.data} trains={trains.data} />,
    weg: <RoadList events={roads.data} onSelect={flyTo} />,
    weer: (
      <EnvironmentReadout
        weather={weather.data}
        warnings={warnings.data}
        airQuality={airQuality.data}
        water={water.data}
        energy={energy.data}
      />
    ),
    stad: <CityReadout parking={parking.data} onSelect={flyTo} />,
    nieuws: <NewsList items={news.data} initialIds={initialNewsIds} />,
  } satisfies Record<SheetTab, ReactNode>;

  const feeds = {
    p2000: incidents,
    ov: vehicles,
    weg: roads,
    weer: weather,
    stad: parking,
    nieuws: news,
  } satisfies Record<SheetTab, Snapshot<unknown>>;

  const layerDock = (
    <LayerDock
      visible={visible}
      onToggle={(layer) => setVisible((current) => ({ ...current, [layer]: !current[layer] }))}
      onSolo={(layer) =>
        setVisible((current) => {
          // already the only one shown: then everything but it
          const alone = layerNames.every((name) => current[name] === (name === layer));
          const next = { ...current };

          for (const name of layerNames) {
            next[name] = alone ? name !== layer : name === layer;
          }

          return next;
        })
      }
      className="pointer-events-auto"
    />
  );

  return (
    <div className="relative h-dvh overflow-clip">
      <CityMap
        threeD={threeD}
        vehicles={vehicles.data}
        trains={trains.data}
        incidents={incidents.data}
        history={history.data}
        aircraft={aircraft.data}
        roads={roads.data}
        traffic={traffic.data}
        airQuality={airQuality.data}
        parking={parking.data}
        water={water.data}
        webcams={webcams.data}
        visible={visible}
        focus={focus}
        pin={pin}
        position={position}
        selectedId={selectedId}
        onSelectIncident={pickOnMap}
        layout={isDesktop ? "desktop" : "mobile"}
        className="absolute inset-0"
      />

      <TopBar
        threeD={threeD}
        search={
          <div className="flex items-center gap-1.5">
            <AddressSearch
              className="min-w-0 flex-1"
              onSelect={showAddress}
              onClear={() => setPin(null)}
            />
            <LocationButton onPosition={setPosition} onCenter={centerPosition} />
          </div>
        }
        toggle={() => setThreeD((value) => !value)}
        // above the panels, so the search results open over them
        className="absolute inset-x-2 top-2 z-10 materialize lg:inset-x-3 lg:top-3"
        // the lead: first, and from the edge it lives on
        style={enter("translateY(-8px)", 0)}
      >
        <div className="hidden items-center gap-x-6 xl:flex">
          <Counter label="ov onderweg" value={vehicles.data.length} />
          <Counter label="zonder gps" value={estimated} />
          <Counter label="p2000" value={incidents.data.length} />
          <Counter label="verbanden" value={linkCount} />
          <Counter label="vliegtuigen" value={aircraft.data.length} />
          <Counter label="op de weg" value={roads.data.length} />
        </div>
      </TopBar>

      {isDesktop ? (
        <>
          <aside
            className="absolute top-21 bottom-3 left-3 flex w-80 materialize flex-col gap-3"
            style={enter("translateX(-10px)", 60)}
          >
            <GlassPanel title="p2000 // alarmering" feed={incidents} className="flex-1">
              {views.p2000}
            </GlassPanel>
            <GlassPanel title="historie // 7 dagen" feed={history} className="shrink-0">
              <HistoryStrip incidents={history.data} />
            </GlassPanel>
          </aside>

          <aside
            className="absolute top-21 right-3 bottom-3 flex w-80 materialize flex-col gap-3"
            style={enter("translateX(10px)", 100)}
          >
            <GlassPanel
              title="systemen"
              feed={feeds[systemTab]}
              className="flex-3"
              toolbar={<SheetTabs tabs={systemTabs} active={systemTab} onChange={setSystemTab} />}
            >
              {/* tabs switch many times a day, so their content swaps without animating */}
              {views[systemTab]}
            </GlassPanel>
            <GlassPanel title="inbox // lokaal nieuws" feed={news} className="flex-2">
              {views.nieuws}
            </GlassPanel>
          </aside>

          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex flex-col items-center gap-1.5">
            {/* as wide as the gap between the two side panels */}
            <div
              className="max-w-[calc(100%-43rem)] materialize"
              style={enter("translateY(8px)", 150)}
            >
              {layerDock}
            </div>
            <Credits />
          </div>
        </>
      ) : (
        <>
          <div className="pointer-events-none absolute inset-x-2 bottom-[max(0.5rem,env(safe-area-inset-bottom))] flex flex-col gap-2">
            <div className="materialize" style={enter("translateY(8px)", 150)}>
              {layerDock}
            </div>

            <section
              className="pointer-events-auto flex materialize flex-col overflow-clip glass"
              style={enter("translateY(12px)", 80)}
            >
              <div className="shrink-0 p-2.5 pb-1.5">
                <SheetTabs
                  tabs={sheetTabs}
                  active={sheetTab}
                  open={sheetOpen}
                  onChange={pickSheetTab}
                />
              </div>
              {/* folding is a height transition so the sheet can be caught and reversed halfway */}
              <div
                inert={!sheetOpen}
                className={cn(
                  "flex flex-col overflow-clip transition-[height,opacity] duration-300 ease-out motion-reduce:transition-none",
                  sheetOpen ? "h-[calc(46dvh-4.5rem)]" : "h-0 opacity-0",
                )}
              >
                <div className="flex shrink-0 justify-end px-2.5 pb-1.5">
                  <FeedStatus feed={feeds[sheetTab]} />
                </div>
                {/* tabs switch many times a day, so their content swaps without animating */}
                <div className="min-h-0 flex-1 scroll-fade overflow-y-auto overscroll-contain">
                  {sheetTab === "p2000" && <HistoryStrip incidents={history.data} />}
                  {views[sheetTab]}
                </div>
              </div>
              <Credits />
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function Credits() {
  return (
    <p className="pointer-events-auto px-2 pb-1 text-center text-[0.5625rem] text-faint">
      kaart{" "}
      <a href="https://openfreemap.org" target="_blank" rel="noreferrer">
        OpenFreeMap
      </a>{" "}
      © OpenMapTiles ©{" "}
      <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
        OpenStreetMap
      </a>{" "}
      · luchtfoto PDOK · radar RainViewer · ov OVapi · weg NDW · lucht Luchtmeetnet · water
      Rijkswaterstaat · waarschuwingen MeteoAlarm · stroom EnergyZero · fiets VeiligStallen · camera
      Gemeente Utrecht · webcams{" "}
      <a href="https://www.windy.com/webcams" target="_blank" rel="noreferrer">
        Windy.com
      </a>
    </p>
  );
}
