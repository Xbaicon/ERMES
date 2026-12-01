import { bindPostalLookup } from "./postal-lookup.js";
import { createLocationChooser } from "./freight-location.js";

const form = document.querySelector("[data-freight-simulator-form]");
if (form) {
  const result = document.querySelector("[data-sim-result]");
  const companySelect = form.elements.companyId;
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  let revision = 0;
  const api = async (path, options = {}) => {
    const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Consulta indisponível.");
    return body;
  };
  const address = () => Object.fromEntries(["postalCode", "street", "neighborhood", "city", "state", "number", "complement"]
    .map((name) => [name, form.elements[name].value]));
  bindPostalLookup(form, { api });
  const chooser = createLocationChooser(document.querySelector("[data-sim-locations]"), {
    api, requestPath: "/api/public/freight/locations", requestBody: () => ({ address: address() }),
    onConfirm: async (token) => {
      const current = revision;
      const companyId = Number(companySelect.value);
      const weightKg = Number(form.elements.weightKg.value);
      const response = await api("/api/public/freight/estimate", {
        method: "POST", body: JSON.stringify({ companyId, weightKg, address: address(), token }),
      });
      if (current !== revision) return;
      const { estimate, company } = response;
      const money = (cents) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
      result.textContent = `${company.name}: ${money(estimate.freightTotalCents)} de frete estimado. `
        + `${(estimate.distanceMeters / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 3 })} km, `
        + `${(estimate.durationSeconds / 60).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} minutos, `
        + `${weightKg.toLocaleString("pt-BR")} kg. Estimativa sujeita à confirmação do Pedido.`;
    },
  });
  form.addEventListener("input", () => { revision++; chooser.clear(); result.textContent = ""; });
  form.addEventListener("change", () => { revision++; chooser.clear(); result.textContent = ""; });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const weight = Number(form.elements.weightKg.value);
    if (!Number.isFinite(weight) || weight <= 0 || weight > 12) {
      result.textContent = "Informe um peso acima de zero e até 12 kg.";
      return;
    }
    result.textContent = "Selecione uma localização confirmada para obter a estimativa.";
    await chooser.load();
  });
  api("/api/public/freight/companies").then(({ available, companies }) => {
    companySelect.replaceChildren();
    for (const company of companies) {
      const option = document.createElement("option");
      option.value = String(company.id);
      option.textContent = company.name;
      companySelect.append(option);
    }
    if (!available) result.textContent = "Simulador temporariamente indisponível: serviço de rotas não configurado.";
    else if (!companies.length) result.textContent = "Nenhuma empresa possui origem confirmada para simulação.";
    submit.disabled = !available || !companies.length;
    companySelect.disabled = !companies.length;
    if (!companies.length) {
      const option = document.createElement("option");
      option.textContent = "Nenhuma empresa disponível";
      companySelect.append(option);
    }
  }).catch((error) => { result.textContent = error.message; });
}
