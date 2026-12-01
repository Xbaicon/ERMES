import { configuredTiles, createBaseTileLayer } from "./tracking-map.js";

export function createLocationChooser(container, { api, requestPath, requestBody, onConfirm }) {
  let generation = 0;
  let active;
  let map;
  let observer;
  let pendingAttempt = null;
  const status = document.createElement("p");
  status.className = "catalog-status";
  status.setAttribute("role", "status");
  const choices = document.createElement("div");
  const mapElement = document.createElement("div");
  mapElement.className = "freight-choice-map";
  mapElement.hidden = true;
  container.replaceChildren(status, choices, mapElement);

  function invalidateAttempt() {
    if (pendingAttempt) {
      pendingAttempt.invalidated = true;
      pendingAttempt.selected.needsConfirmation = true;
    }
    pendingAttempt = null;
  }

  function closeMap() {
    invalidateAttempt();
    if (active) active.confirm.disabled = true;
    active = null;
    observer?.disconnect();
    map?.remove();
    map = null;
    mapElement.hidden = true;
  }

  function clear() {
    generation++;
    closeMap();
    choices.replaceChildren();
    status.textContent = "";
  }

  const request = (body) => api(typeof requestPath === "function" ? requestPath() : requestPath,
    { method: "POST", body: JSON.stringify({ ...requestBody?.(), ...body }) });

  function showMap(item, confirm) {
    closeMap();
    const tiles = configuredTiles(document);
    if (!tiles.url || !window.L) {
      status.textContent = "Mapa-base indisponível. A confirmação exige a conferência do ponto no mapa.";
      return;
    }

    mapElement.hidden = false;
    map = window.L.map(mapElement).setView([item.latitude, item.longitude], 17);
    const current = { confirm, ready: false, marker: null, moving: false };
    active = current;
    const layer = createBaseTileLayer(window.L, tiles);
    const failed = new Set();
    const loaded = new Set();
    const update = () => {
      if (active !== current) return;
      const bounds = mapElement.getBoundingClientRect();
      const visible = (tile) => {
        const rect = tile.getBoundingClientRect();
        return rect.right > bounds.left && rect.left < bounds.right
          && rect.bottom > bounds.top && rect.top < bounds.bottom && rect.width > 0 && rect.height > 0;
      };
      const incomplete = [...failed].some(visible);
      const loading = layer.isLoading();
      current.ready = !current.moving && !loading && !incomplete && [...loaded].some(visible)
        && map.getBounds().contains(current.marker.getLatLng());
      const point = current.marker.getLatLng();
      if (pendingAttempt && (!current.ready || point.lat !== pendingAttempt.point.lat || point.lng !== pendingAttempt.point.lng)) {
        invalidateAttempt();
      }
      confirm.disabled = Boolean(pendingAttempt) || !current.ready;
      if (!pendingAttempt) status.textContent = incomplete || (!loading && !loaded.size)
        ? "Mapa-base indisponível ou incompleto. Tente abrir o mapa novamente antes de confirmar."
        : current.ready
          ? current.needsConfirmation ? "A conferência mudou. Confira o ponto no mapa e confirme novamente."
            : item.kind === "approximate" ? "Localização aproximada. Arraste o marcador até o ponto correto e confirme. O CEP e o número cadastrados serão preservados."
            : "Confira o ponto no mapa e confirme a localização."
          : loading ? "Carregando o mapa-base…" : "Mantenha o marcador visível para confirmar.";
    };
    current.update = update;
    const suspend = () => {
      invalidateAttempt();
      current.moving = true;
      current.ready = false;
      confirm.disabled = true;
    };
    const resume = () => { current.moving = false; update(); };
    current.marker = window.L.marker([item.latitude, item.longitude], { draggable: item.kind === "approximate" })
      .addTo(map).on("dragstart", suspend).on("move", update).on("dragend", resume);
    map.on("movestart", suspend).on("moveend", resume);
    layer.on("loading load", update)
      .on("tileerror", ({ tile }) => { failed.add(tile); update(); })
      .on("tileload", ({ tile }) => { loaded.add(tile); update(); })
      .on("tileunload", ({ tile }) => { failed.delete(tile); loaded.delete(tile); update(); })
      .addTo(map);
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => { if (active === current) { map.invalidateSize(); update(); } });
      observer.observe(mapElement);
    }
    requestAnimationFrame(() => { if (active === current) { map.invalidateSize(); update(); } });
  }

  async function load() {
    clear();
    const current = generation;
    status.textContent = "Buscando localizações…";
    const slowNotice = setTimeout(() => {
      if (current === generation) status.textContent = "A consulta está demorando. Aguarde enquanto buscamos uma localização compatível…";
    }, 3000);
    try {
      const { locations } = await request();
      if (current !== generation) return;
      if (!locations.some((item) => item.token)) {
        status.textContent = "Nenhum ponto compatível. Confira CEP, município, UF e logradouro antes de tentar novamente.";
      } else {
        status.textContent = window.L ? "Confira o endereço e o ponto no mapa antes de confirmar."
          : "Mapa indisponível. Recarregue a página para tentar novamente.";
      }
      locations.forEach((item) => {
        const card = document.createElement("div");
        card.className = "dashboard-card freight-choice";
        const label = document.createElement("p");
        label.textContent = [item.interpreted.street, item.interpreted.number,
          item.interpreted.neighborhood, item.interpreted.city,
          item.interpreted.state, item.interpreted.postalCode].filter(Boolean).join(" · ");
        const note = document.createElement("small");
        const review = [...item.mismatch, ...(item.unverified ?? [])];
        note.textContent = item.kind === "approximate" ? `Localização aproximada. Confira: ${review.join(", ")}.`
          : !item.eligible ? `Localização incompatível: ${review.join(", ")}.`
          : review.length ? `Confira os dados não verificados: ${review.join(", ")}.`
          : "Localização precisa sugerida pelo provedor.";
        card.append(label, note);
        if (item.token && window.L) {
          const confirm = document.createElement("button");
          confirm.className = "button button-dark button-small";
          confirm.type = "button";
          confirm.textContent = item.kind === "approximate" ? "Confirmar ponto ajustado" : "Confirmar esta localização";
          confirm.disabled = true;
          confirm.addEventListener("click", async () => {
            if (current !== generation || pendingAttempt || active?.confirm !== confirm) return;
            const selected = active;
            selected.update();
            if (!selected.ready) return;
            const point = selected.marker.getLatLng();
            const attempt = { selected, point: { lat: point.lat, lng: point.lng }, invalidated: false };
            selected.needsConfirmation = false;
            pendingAttempt = attempt;
            const valid = () => current === generation && active === selected && pendingAttempt === attempt
              && !attempt.invalidated && selected.ready
              && selected.marker.getLatLng().lat === attempt.point.lat
              && selected.marker.getLatLng().lng === attempt.point.lng;
            confirm.disabled = true;
            status.textContent = "Validando a localização…";
            try {
              let token = item.token;
              if (item.kind === "approximate") {
                ({ token } = await request({ selection: { token, confirmed: true,
                  latitude: attempt.point.lat, longitude: attempt.point.lng } }));
              }
              if (current !== generation || active !== selected || pendingAttempt !== attempt) return;
              selected.update();
              if (!valid()) return;
              await onConfirm(token, valid);
              if (valid()) {
                closeMap();
                choices.replaceChildren();
                status.textContent = "Localização confirmada.";
              }
            } catch (error) {
              if (valid()) status.textContent = error.message;
            } finally {
              if (pendingAttempt === attempt) {
                pendingAttempt = null;
                confirm.disabled = !selected.ready;
              }
            }
          });
          const see = document.createElement("button");
          see.className = "button button-outline button-small";
          see.type = "button";
          see.textContent = "Ver no mapa";
          see.addEventListener("click", () => showMap(item, confirm));
          card.append(see, confirm);
        }
        choices.append(card);
      });
    } catch (error) { if (current === generation) status.textContent = error.message; }
    finally { clearTimeout(slowNotice); }
  }
  return { load, clear };
}
