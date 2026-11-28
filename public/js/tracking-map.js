export const defaultTiles = Object.freeze({
  url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution: '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>',
  maxZoom: 19,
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
  return { url: url.content.trim(), attribution: label.innerHTML, maxZoom: defaultTiles.maxZoom };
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

export function createTrackingMap({ element, setMessage, leaflet, tiles = defaultTiles }) {
  let map;
  let layers;
  let lastGeometry;
  let lastLatest;
  function clear() {
    map?.remove();
    map = layers = lastGeometry = lastLatest = undefined;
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
      const markerLabel = `${markerKind} · período #${position.periodId}${courierLabel} · ${position.capturedAt}`;
      const geometry = JSON.stringify([paths, latest, position.periodId, markerLabel]);
      if (lastGeometry === geometry) return;
      element.hidden = false;
      try {
        const initial = !map;
        if (initial) {
          map = leaflet.map(element, { scrollWheelZoom: false });
          layers = leaflet.layerGroup().addTo(map);
          if (tiles.url) {
            leaflet.tileLayer(tiles.url, { attribution: tiles.attribution, maxZoom: tiles.maxZoom })
              .on("tileerror", () => setMessage("Mapa base indisponível. As posições registradas continuam visíveis."))
              .on("tileload", () => setMessage(""))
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
        if (initial) map.fitBounds(points, { padding: [24, 24], maxZoom: 16 });
        else if (latest && latest.toString() !== lastLatest) {
          map.panInside(latest, { padding: [24, 24], animate: false });
        }
        lastLatest = latest?.toString();
        lastGeometry = geometry;
      } catch {
        clear();
        setMessage("Mapa indisponível. Os dados registrados continuam disponíveis em texto.");
      }
    },
  };
}
