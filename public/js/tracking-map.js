import { formatDateTime } from "./presentation.js";
export const defaultTiles = Object.freeze({
  url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution: '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>',
  maxZoom: 19,
  inspectResponses: true,
});

export const periodColors = ["#226bc5", "#a04906", "#147052", "#8845a2", "#a1395a", "#34586d"];

export function configuredTiles(document) {
  const url = document.querySelector('meta[name="ermes-map-tile-url"]');
  if (!url) return defaultTiles;
  const attribution = document.querySelector('meta[name="ermes-map-tile-attribution"]')?.content.trim();
  if (!url.content.trim() || !attribution) return { url: "" };
  // Leaflet accepts attribution as HTML, whereas deployment configuration is plain text.
  const label = document.createElement("span");
  label.textContent = attribution;
  return { url: url.content.trim(), attribution: label.innerHTML, maxZoom: defaultTiles.maxZoom,
    inspectResponses: false };
}

export function inspectableTileLayer(layer, fetchTile, objectUrls) {
  const inFlight = new WeakMap();
  const blobUrls = new WeakMap();
  layer.createTile = (coords, done) => {
    const tile = document.createElement("img");
    tile.alt = "";
    const controller = new AbortController();
    inFlight.set(tile, controller);
    const fail = (error) => {
      if (!inFlight.has(tile)) return;
      inFlight.delete(tile);
      done(error, tile);
    };
    Promise.resolve().then(() => fetchTile(layer.getTileUrl(coords), {
      mode: "cors", credentials: "omit", cache: "default",
      referrerPolicy: "strict-origin-when-cross-origin", signal: controller.signal,
    })).then((response) => {
      if (!response.ok || response.headers.get("x-blocked") !== null) {
        throw new Error("O provedor cartográfico recusou o tile.");
      }
      return response.blob();
    }).then((blob) => {
      if (!inFlight.has(tile)) return;
      const url = objectUrls.createObjectURL(blob);
      blobUrls.set(tile, url);
      tile.onload = () => {
        if (!inFlight.has(tile)) return;
        inFlight.delete(tile);
        done(null, tile);
      };
      tile.onerror = () => fail(new Error("O tile recebido é inválido."));
      tile.src = url;
    }).catch(fail);
    return tile;
  };
  layer.on("tileunload", ({ tile }) => {
    inFlight.get(tile)?.abort();
    inFlight.delete(tile);
    tile.onload = tile.onerror = null;
    const url = blobUrls.get(tile);
    if (url) objectUrls.revokeObjectURL(url);
    blobUrls.delete(tile);
  });
  return layer;
}

function mapPoint({ latitude, longitude }) {
  // Web Mercator cannot represent latitudes beyond these limits.
  return Math.abs(latitude) <= 85.0511287798 ? [latitude, longitude] : null;
}

export function periodSegments(positions, gap = 120_000) {
  const segments = [];
  let segment = [];
  let previous = null;
  for (const position of positions) {
    const point = mapPoint(position);
    if (!point || (previous && (Date.parse(position.capturedAt) - Date.parse(previous.capturedAt) >= gap
      || Math.abs(position.longitude - previous.longitude) > 180))) {
      if (segment.length) segments.push(segment);
      segment = [];
    }
    if (point) segment.push(point);
    previous = point ? position : null;
  }
  if (segment.length) segments.push(segment);
  return segments;
}

export function trackingDisplayReference({ activePeriodId, activePeriodPosition, latestPosition }) {
  if (activePeriodId != null && activePeriodPosition?.periodId === activePeriodId) {
    return { position: activePeriodPosition, fromActivePeriod: true };
  }
  return { position: latestPosition, fromActivePeriod: false };
}

export function createBaseTileLayer(leaflet, tiles, fetchTile = globalThis.fetch, objectUrls = globalThis.URL) {
  const layer = leaflet.tileLayer(tiles.url, { attribution: tiles.attribution, maxZoom: tiles.maxZoom,
    referrerPolicy: "strict-origin-when-cross-origin" });
  return tiles.inspectResponses ? inspectableTileLayer(layer, fetchTile, objectUrls) : layer;
}

export function createTrackingMap({ element, setMessage, leaflet, tiles = defaultTiles,
  fetchTile = globalThis.fetch, objectUrls = globalThis.URL, Observer = globalThis.ResizeObserver }) {
  const failedTiles = new Set();
  let map;
  let layers;
  let lastGeometry;
  let lastLatest;
  let observer;
  let pendingBounds;
  let pendingCenter;

  function updateViewport() {
    if (!map || element.clientWidth === 0) return;
    map.invalidateSize?.({ animate: false, debounceMoveend: true });
    if (pendingBounds) map.fitBounds(pendingBounds, { padding: [24, 24], maxZoom: 16 });
    else if (pendingCenter) map.panInside(pendingCenter, { padding: [24, 24], animate: false });
    pendingBounds = pendingCenter = undefined;
  }
  function clear() {
    observer?.disconnect();
    observer = pendingBounds = pendingCenter = undefined;
    map?.remove();
    map = layers = lastGeometry = lastLatest = undefined;
    failedTiles.clear();
    element.hidden = true;
    setMessage("");
  }

  return {
    clear,
    render(tracking) {
      const { periods, state } = tracking;
      const { position, fromActivePeriod } = trackingDisplayReference(tracking);
      if (!position) return clear();
      if (!leaflet) return setMessage("Mapa indisponível. Os dados registrados continuam disponíveis em texto.");
      const paths = periods.map((period) => periodSegments(period.positions));
      const latest = mapPoint(position);
      const points = paths.flat(2);
      if (latest) points.push(latest);
      if (!points.length) {
        clear();
        return setMessage("Posição fora da área representável pelo mapa.");
      }
      const markerKind = fromActivePeriod
        ? state === "updated" ? "Posição do período ativo" : "Última posição do período ativo"
        : "Última posição conhecida";
      const origin = periods.find((period) => period.id === position.periodId);
      const courierId = origin?.courierId ?? position.courierId;
      const courierLabel = courierId == null ? ""
        : ` · motoboy ${origin?.courierName ? `${origin.courierName} ` : ""}(#${courierId})`;
      const markerLabel = `${markerKind} · período #${position.periodId}${courierLabel} · ${formatDateTime(position.capturedAt)}`;
      const geometry = JSON.stringify([paths, latest, position.periodId, markerLabel]);
      if (lastGeometry === geometry) return;
      element.hidden = false;
      try {
        const initial = !map;
        if (initial) {
          map = leaflet.map(element, { scrollWheelZoom: false });
          if (Observer) {
            observer = new Observer(updateViewport);
            observer.observe(element);
          }
          layers = leaflet.layerGroup().addTo(map);
          if (tiles.url) {
            const layer = createBaseTileLayer(leaflet, tiles, fetchTile, objectUrls);
            const updateNotice = () => setMessage(failedTiles.size
              ? "Mapa base indisponível ou incompleto. As posições registradas continuam visíveis." : "");
            layer.on("tileerror", ({ tile }) => { failedTiles.add(tile); updateNotice(); })
              .on("tileload", ({ tile }) => { failedTiles.delete(tile); updateNotice(); })
              .on("tileunload", ({ tile }) => { failedTiles.delete(tile); updateNotice(); })
              .addTo(map);
          } else {
            setMessage("Mapa base desabilitado. As posições registradas continuam visíveis.");
          }
        }
        layers.clearLayers();
        paths.forEach((segments, index) => {
          const color = periodColors[index % periodColors.length];
          for (const segment of segments) {
            if (segment.length === 1) leaflet.circleMarker(segment[0], { radius: 4, color }).addTo(layers);
            else leaflet.polyline(segment, { color, weight: 4, dashArray: index % 2 ? "8 5" : null }).addTo(layers);
          }
        });
        if (latest) leaflet.marker(latest, { alt: markerLabel, title: markerLabel }).addTo(layers);
        if (initial || pendingBounds) pendingBounds = points;
        else if (latest && latest.toString() !== lastLatest) pendingCenter = latest;
        if (pendingBounds || pendingCenter) updateViewport();
        lastLatest = latest?.toString();
        lastGeometry = geometry;
      } catch {
        clear();
        setMessage("Mapa indisponível. Os dados registrados continuam disponíveis em texto.");
      }
    },
  };
}
