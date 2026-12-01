import { inspectableTileLayer } from "./tracking-map.js";

export function createLocationChooser(container, { api, requestPath, requestBody, onConfirm }) {
  let generation = 0;
  let map;
  const status = document.createElement("p");
  status.className = "catalog-status";
  status.setAttribute("role", "status");
  const choices = document.createElement("div");
  const mapElement = document.createElement("div");
  mapElement.className = "freight-choice-map";
  mapElement.hidden = true;
  container.replaceChildren(status, choices, mapElement);
  function clear() {
    generation++;
    map?.remove();
    map = null;
    choices.replaceChildren();
    mapElement.hidden = true;
    status.textContent = "";
  }
  async function load() {
    clear();
    const current = generation;
    status.textContent = "Buscando localizações…";
    try {
      const { locations } = await api(typeof requestPath === "function" ? requestPath() : requestPath,
        { method: "POST", body: JSON.stringify(requestBody?.() ?? {}) });
      if (current !== generation) return;
      if (!locations.length) { status.textContent = "Nenhuma localização encontrada. Corrija o endereço e tente novamente."; return; }
      status.textContent = "Confira endereço, divergências e ponto no mapa antes de confirmar.";
      locations.forEach((item) => {
        let viewed = false;
        const card = document.createElement("div");
        card.className = "dashboard-card freight-choice";
        const label = document.createElement("p");
        label.textContent = [item.interpreted.street, item.interpreted.number,
          item.interpreted.neighborhood, item.interpreted.city,
          item.interpreted.state, item.interpreted.postalCode].filter(Boolean).join(" · ");
        const note = document.createElement("small");
        note.textContent = item.mismatch.length ? `Divergências: ${item.mismatch.join(", ")}. Corrija o endereço se necessário.`
          : item.unverified?.length ? `Sem confirmação cadastral de: ${item.unverified.join(", ")}. Confira visualmente.`
            : "Correspondência cadastral completa. Confirme visualmente a posição.";
        card.append(label, note);
        if (Number.isFinite(item.latitude) && Number.isFinite(item.longitude) && window.L) {
          const see = document.createElement("button");
          see.className = "button button-outline button-small";
          see.type = "button";
          see.textContent = "Ver no mapa";
          see.addEventListener("click", () => {
            map?.remove();
            mapElement.hidden = false;
            map = window.L.map(mapElement).setView([item.latitude, item.longitude], 17);
            const tiles = inspectableTileLayer(window.L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
              attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>', maxZoom: 19,
            }), globalThis.fetch, globalThis.URL);
            tiles.on("tileerror", () => { status.textContent = "Mapa-base indisponível. Confira também os dados textuais."; });
            tiles.addTo(map);
            window.L.marker([item.latitude, item.longitude]).addTo(map);
            viewed = true;
            if (confirm) confirm.disabled = false;
            requestAnimationFrame(() => map?.invalidateSize());
          });
          card.append(see);
        }
        let confirm;
        if (item.eligible && item.token && window.L) {
          confirm = document.createElement("button");
          confirm.className = "button button-dark button-small";
          confirm.type = "button";
          confirm.textContent = "Confirmar esta localização";
          confirm.disabled = true;
          confirm.addEventListener("click", async () => {
            if (current !== generation || !viewed) return;
            confirm.disabled = true;
            status.textContent = "Calculando rota e frete…";
            try {
              await onConfirm(item.token);
              if (current === generation) status.textContent = "Localização confirmada.";
            } catch (error) {
              if (current === generation) status.textContent = error.message;
            } finally { confirm.disabled = false; }
          });
          card.append(confirm);
        }
        choices.append(card);
      });
    } catch (error) { if (current === generation) status.textContent = error.message; }
  }
  return { load, clear };
}
