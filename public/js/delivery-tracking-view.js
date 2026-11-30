import { formatDateTime } from "./presentation.js";
import { createDeliveryTracking } from "./delivery-tracking.js";
import { configuredTiles, createTrackingMap, periodColors, trackingDisplayReference } from "./tracking-map.js";

export const trackingLabels = Object.freeze({
  updated: "Localização atualizada",
  stale: "Localização desatualizada",
  unavailable: "Localização indisponível",
  paused: "Rastreamento pausado",
  ended: "Rastreamento encerrado",
});

const coordinates = ({ latitude, longitude }) => `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`;

export function renderTrackingHistory(history, periods) {
  const document = history.ownerDocument;
  history.replaceChildren(...periods.map((period, index) => {
    const item = document.createElement("li");
    item.style.borderInlineStartColor = periodColors[index % periodColors.length];
    const title = document.createElement("strong");
    title.textContent = `Período #${period.id} · ${period.courierName} (#${period.courierId})`;
    const summary = document.createElement("small");
    const count = period.positions.length;
    const range = `${formatDateTime(period.startedAt)} – ${period.endedAt ? formatDateTime(period.endedAt) : "em andamento"}`;
    summary.textContent = `${range} · ${count === 1 ? "1 posição" : `${count} posições`}`;
    item.append(title, summary);
    if (count) {
      const last = document.createElement("small");
      const position = period.positions.at(-1);
      last.textContent = `Último registro: ${formatDateTime(position.capturedAt)} · ${coordinates(position)}`;
      item.append(last);
    }
    return item;
  }));
}

export function createTrackingView(root, role, leaflet, tiles) {
  root.innerHTML = `
    <h4>Rastreamento geográfico</h4>
    <p class="tracking-status" data-tracking-status role="status"></p>
    <p class="form-copy" data-tracking-notice role="status" hidden></p>
    ${role === "courier" ? `
      <p class="form-copy" data-tracking-feedback role="status" hidden></p>
      <button class="button button-outline button-small" type="button" data-tracking-enable hidden>Ativar localização</button>
      <p class="form-copy">Mantenha o painel aberto em primeiro plano durante o deslocamento.</p>
    ` : `
      <p class="tracking-reference" data-tracking-latest hidden></p>
      <p class="form-copy" data-tracking-time hidden></p>
      <div class="tracking-map" data-tracking-map aria-label="Mapa das posições registradas" hidden></div>
      <p class="form-copy" data-tracking-map-message role="status" hidden></p>
      <details class="tracking-coordinates" data-tracking-coordinates hidden>
        <summary>Coordenadas da posição exibida</summary>
        <p data-tracking-coordinates-value></p>
      </details>
      <details data-tracking-history hidden><summary>Histórico por período</summary><ol></ol></details>
    `}`;
  const find = (name) => root.querySelector(`[data-tracking-${name}]`);
  const status = find("status");
  const notice = find("notice");
  const latest = find("latest");
  const time = find("time");
  const coordinatesDisclosure = find("coordinates");
  const coordinatesValue = find("coordinates-value");
  const history = find("history");
  const feedback = find("feedback");
  const enable = find("enable");
  const setText = (node, value) => {
    if (node.textContent !== value) node.textContent = value;
    node.hidden = !value;
  };
  const map = latest && createTrackingMap({
    element: find("map"), leaflet, tiles, setMessage: (value) => setText(find("map-message"), value),
  });
  let lastHistory;
  function setState(state) {
    status.dataset.state = state || "";
    setText(status, trackingLabels[state] || "");
  }
  return {
    enable,
    clear() {
      root.hidden = true;
      setState(null);
      setText(notice, "");
      if (feedback) {
        setText(feedback, "");
        enable.hidden = true;
      }
      if (latest) {
        setText(latest, "");
        setText(time, "");
        setText(coordinatesValue, "");
        coordinatesDisclosure.hidden = true;
        coordinatesDisclosure.open = false;
        history.querySelector("ol").replaceChildren();
        history.hidden = true;
        history.open = false;
        lastHistory = undefined;
        map.clear();
      }
    },
    notice(value) {
      root.hidden = false;
      setText(notice, value);
      if (feedback) this.feedback("");
    },
    feedback(value, offerEnable = false) {
      setText(feedback, value);
      enable.hidden = !offerEnable;
    },
    courier(state) {
      root.hidden = false;
      setText(notice, "");
      setState(state);
      if (state === "paused" || state === "ended") this.feedback("");
    },
    participant(tracking) {
      root.hidden = false;
      setText(notice, "");
      setState(tracking.state);
      const { position, fromActivePeriod } = trackingDisplayReference(tracking);
      const label = fromActivePeriod
        ? tracking.state === "updated" ? "Posição do período ativo" : "Última posição do período ativo"
        : tracking.state === "updated" ? "Posição corrente" : "Última posição conhecida";
      const origin = tracking.periods.find((period) => period.id === position?.periodId);
      const courier = origin?.courierId ?? position?.courierId;
      const courierLabel = courier == null ? ""
        : ` · motoboy ${origin?.courierName ? `${origin.courierName} ` : ""}(#${courier})`;
      setText(latest, position ? `${label} · período #${position.periodId}${courierLabel}` : "Nenhuma posição registrada.");
      setText(time, position ? `Última atualização exibida: ${formatDateTime(position.capturedAt)}` : "");
      setText(coordinatesValue, position ? coordinates(position) : "");
      coordinatesDisclosure.hidden = !position;
      if (!position) coordinatesDisclosure.open = false;
      const historyKey = JSON.stringify(tracking.periods.map((period) => [
        period.id, period.startedAt, period.endedAt, period.courierName,
        period.positions.length, period.positions.at(-1)?.id,
      ]));
      if (lastHistory !== historyKey) {
        renderTrackingHistory(history.querySelector("ol"), tracking.periods);
        history.hidden = tracking.periods.length === 0;
        lastHistory = historyKey;
      }
      map.render(tracking);
    },
  };
}

export function mountDeliveryTracking({ role, user, api, root }) {
  const view = createTrackingView(root, role, window.L, configuredTiles(document));
  let leaving = false;
  let frozen = false;
  const inactive = () => leaving || frozen || document.hidden || navigator.onLine === false;
  const tracking = createDeliveryTracking({
    role, userId: user.id, api, view, suspended: inactive(),
    geolocation: window.isSecureContext ? navigator.geolocation : undefined,
    permissions: navigator.permissions,
  });
  const sync = () => inactive()
    ? tracking.suspend({ offline: !leaving && !frozen && !document.hidden && navigator.onLine === false })
    : tracking.resume();
  document.addEventListener("visibilitychange", sync);
  document.addEventListener("freeze", () => { frozen = true; sync(); });
  document.addEventListener("resume", () => { frozen = false; sync(); });
  window.addEventListener("pagehide", () => { leaving = true; sync(); });
  window.addEventListener("pageshow", () => { leaving = false; sync(); });
  window.addEventListener("offline", sync);
  window.addEventListener("online", sync);
  document.addEventListener("ermes:logout", tracking.dispose, { once: true });
  view.enable?.addEventListener("click", tracking.enableLocation);
  return tracking;
}
