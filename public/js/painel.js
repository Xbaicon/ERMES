import { setupClientCatalog } from "./client-cart.js";
import { setupClientDrafts } from "./client-drafts.js";
import { setupClientPayments } from "./client-payments.js";
import { setupCompanyDrafts } from "./company-drafts.js";
import { formatMoney as money, setupDeliveryPanel } from "./delivery-panels.js";
import { setupOrderChat } from "./order-chat.js";
import { setupDashboardNavigation } from "./dashboard-navigation.js";
import { vehicleLabel } from "./presentation.js";
import { createSessionEvents } from "./session-events.js";
import { bindPostalLookup } from "./postal-lookup.js";
import { createLocationChooser } from "./freight-location.js";

(function () {
  "use strict";
  const sessionEvents = createSessionEvents();
  let sessionInvalid = false;
  sessionEvents.subscribe((kind) => {
    if (kind === "logout-complete") return;
    sessionInvalid = true;
    document.dispatchEvent(new Event("ermes:logout"));
    window.location.replace("login.html");
  });

  async function api(path, options = {}) {
    if (sessionInvalid) throw new Error("A sessão foi alterada em outra aba.");
    const response = await fetch(path, { credentials: "same-origin", headers: { "Content-Type": "application/json" }, ...options });
    const data = await response.json().catch(() => ({}));
    if (sessionInvalid) throw new Error("A sessão foi alterada em outra aba.");
    if (!response.ok) {
      const error = new Error(data.error || "Opera\u00e7\u00e3o n\u00e3o conclu\u00edda.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function escapeHtml(value) {
    const element = document.createElement("span");
    element.textContent = String(value || "");
    return element.innerHTML;
  }

  function showMessage(element, message, type = "error") {
    element.textContent = message;
    element.className = `form-message ${type}`;
    element.hidden = false;
  }

  function masks() {
    const digits = (value) => String(value || "").replace(/\D/g, "");
    document.querySelectorAll("[data-mask]").forEach((input) => input.addEventListener("input", () => {
      const raw = digits(input.value);
      if (input.dataset.mask === "cpf") input.value = raw.slice(0, 11).replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
      if (input.dataset.mask === "phone") input.value = raw.slice(0, 11).replace(/(\d{2})(\d)/, "($1) $2").replace(/(\d{5})(\d{1,4})$/, "$1-$2");
      if (input.dataset.mask === "postal-code") input.value = raw.slice(0, 8).replace(/(\d{5})(\d)/, "$1-$2");
    }));
  }

  async function loadProducts(canAdminister) {
    const list = document.querySelector("[data-products-list]");
    const { products } = await api("/api/company/products");
    list.innerHTML = products.length ? products.map((product) => `
      <article class="list-item">
        <div><strong>${escapeHtml(product.name)}</strong><small>${money(product.priceCents)} · ${product.unitWeightKg} kg</small></div>
        ${canAdminister ? `<button class="status-pill ${product.isAvailable ? "active" : ""}" data-product-id="${product.id}" ${product.archivedAt ? "disabled" : ""} data-product-available="${product.isAvailable}">${product.archivedAt ? "Arquivado" : product.isAvailable ? "Disponível" : "Indisponível"}</button>`
    : `<span class="status-pill ${product.isAvailable ? "active" : ""}">${product.isAvailable ? "Disponível" : "Indisponível"}</span>`}
        ${canAdminister && !product.archivedAt ? `<details><summary>Editar produto</summary><form data-edit-product="${product.id}" class="form">
          <label>Nome<input name="name" value="${escapeHtml(product.name)}" required maxlength="200"></label>
          <label>Descrição<textarea name="description" maxlength="2000">${escapeHtml(product.description || "")}</textarea></label>
          <label>Preço em centavos<input name="priceCents" type="number" min="0" step="1" value="${product.priceCents}" required></label>
          <label>Peso (kg)<input name="unitWeightKg" type="number" min="0.000001" step="any" value="${product.unitWeightKg}" required></label>
          <button type="submit">Salvar produto</button><button type="button" data-archive-product="${product.id}">Arquivar</button>
          <p role="status" data-product-feedback></p></form></details>` : ""}
      </article>`).join("") : '<p class="empty-copy">Nenhum produto cadastrado.</p>';
    list.querySelectorAll("[data-edit-product]").forEach(form => form.addEventListener("submit", async event => {
      event.preventDefault();
      const body=Object.fromEntries(new FormData(form)); body.priceCents=Number(body.priceCents); body.unitWeightKg=Number(body.unitWeightKg);
      try { await api(`/api/company/products/${form.dataset.editProduct}`,{method:"PATCH",body:JSON.stringify(body)}); await loadProducts(canAdminister); }
      catch(error) { form.querySelector("[data-product-feedback]").textContent=error.message; }
    }));
    list.querySelectorAll("[data-archive-product]").forEach(button => button.addEventListener("click",async () => {
      if (!window.confirm("Arquivar este produto? Ele deixará de estar disponível para novos Pedidos.")) return;
      try { await api(`/api/company/products/${button.dataset.archiveProduct}`,{method:"PATCH",body:JSON.stringify({archived:true})}); await loadProducts(canAdminister); }
      catch(error) { button.closest("form").querySelector("[data-product-feedback]").textContent=error.message; }
    }));
    list.querySelectorAll("[data-product-id]").forEach((button) => button.addEventListener("click", async () => {
      await api(`/api/company/products/${button.dataset.productId}`, { method: "PATCH", body: JSON.stringify({ isAvailable: button.dataset.productAvailable !== "true" }) });
      await loadProducts(canAdminister);
    }));
  }

  async function loadCouriers() {
    const list = document.querySelector("[data-couriers-list]");
    const { couriers } = await api("/api/company/couriers");
    list.innerHTML = couriers.length ? couriers.map((courier) => `
      <article class="list-item"><div><strong>${escapeHtml(courier.fullName)}</strong><small>${escapeHtml(vehicleLabel(courier.vehicleType))} · ${escapeHtml(courier.email)}</small></div><span class="status-pill ${courier.isOnline ? "active" : ""}">${courier.isOnline ? "Online" : "Offline"}</span>
      <details><summary>Atualizar veículo para motocicleta</summary><form data-courier-vehicle="${courier.id}" class="form">
      <label>Identificação<input name="vehicleIdentifier" maxlength="100" value="${escapeHtml(courier.vehicleIdentifier||"")}"></label>
      <label>Placa<input name="plate" maxlength="100" value="${escapeHtml(courier.plate||"")}"></label>
      <label>CNH<input name="cnh" maxlength="100" value="${escapeHtml(courier.cnh||"")}"></label>
      <button>Salvar como motocicleta</button><p role="status"></p></form></details></article>`).join("") : '<p class="empty-copy">Nenhum motoboy vinculado.</p>';
    list.querySelectorAll("[data-courier-vehicle]").forEach(form=>form.addEventListener("submit",async event=>{
      event.preventDefault();
      try{await api(`/api/company/couriers/${form.dataset.courierVehicle}/vehicle`,{method:"PATCH",body:JSON.stringify({...Object.fromEntries(new FormData(form)),vehicleType:"motorcycle"})});await loadCouriers();}
      catch(error){form.querySelector('[role="status"]').textContent=error.message;}
    }));
  }

  async function loadFreightConfig() {
    const form = document.querySelector("[data-freight-config-form]");
    const { freightConfig } = await api("/api/company/freight-config");
    Object.entries(freightConfig).forEach(([field, value]) => { form.elements[field].value = value; });
  }

  async function loadCompanyUsers() {
    const list = document.querySelector("[data-company-users-list]");
    const { users } = await api("/api/company/users");
    list.innerHTML = users.length ? users.map((user) => `
      <article class="list-item"><div><strong>${escapeHtml(user.fullName)}</strong>
      <small>${escapeHtml(user.email)} · ${user.companyProfile === "RESPONSAVEL" ? "Responsável" : "Atendente"}</small></div></article>`).join("")
      : '<p class="empty-copy">Nenhum usuário cadastrado.</p>';
  }

  async function setupCompany(user) {
    const canAdminister = user.companyProfile === "RESPONSAVEL";
    const freightLocation = document.querySelector("[data-company-freight-location]");
    freightLocation.hidden = !canAdminister;
    if (canAdminister) {
      const status = freightLocation.querySelector("[data-company-location-status]");
      const form = freightLocation.querySelector("[data-company-freight-address]");
      const message = form.querySelector("[data-company-address-message]");
      const search = freightLocation.querySelector("[data-company-location-search]");
      const save = form.querySelector('button[type="submit"]');
      const fields = ["postalCode", "street", "number", "complement", "neighborhood", "city", "state"];
      const inputs = fields.map((field) => form.elements[field]);
      const setAddressReadOnly = (readOnly) => inputs.forEach((input) => { input.readOnly = readOnly; });
      setAddressReadOnly(true);
      const renderAddress = ({ address, confirmed }) => {
        for (const field of fields) form.elements[field].value = address?.[field] ?? "";
        search.disabled = !fields.filter((field) => field !== "complement").every((field) => address?.[field]);
        status.textContent = confirmed ? "Localização confirmada para cotações." : search.disabled
          ? "Cadastre e salve o endereço do estabelecimento para localizar no mapa."
          : "Confira e confirme a localização no mapa antes de cotar frete.";
      };
      bindPostalLookup(form, { api });
      const chooser = createLocationChooser(freightLocation.querySelector("[data-company-location-choices]"), {
        api, requestPath: "/api/company/freight-location/candidates",
        onConfirm: async (token, isCurrent) => {
          await api("/api/company/freight-location", { method: "POST", body: JSON.stringify({ token }) });
          if (isCurrent()) status.textContent = "Localização do estabelecimento confirmada.";
        },
      });
      form.addEventListener("input", () => {
        chooser.clear();
        search.disabled = true;
        status.textContent = "Salve o endereço antes de conferir a localização.";
      });
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (save.disabled) return;
        const address = Object.fromEntries(fields.map((field) => [field, form.elements[field].value]));
        save.disabled = true;
        chooser.clear();
        search.disabled = true;
        message.textContent = "Salvando endereço…";
        setAddressReadOnly(true);
        try {
          renderAddress(await api("/api/company/freight-location", { method: "PATCH", body: JSON.stringify({ address }) }));
          message.textContent = "Endereço salvo.";
        } catch (error) { message.textContent = error.message; }
        finally {
          setAddressReadOnly(false);
          save.disabled = false;
        }
      });
      search.addEventListener("click", () => chooser.load());
      document.addEventListener("ermes:logout", () => chooser.clear(), { once: true });
      api("/api/company/freight-location").then(renderAddress)
        .catch((error) => { status.textContent = error.message; })
        .finally(() => { setAddressReadOnly(false); save.disabled = false; });
    }
    document.querySelector("[data-product-form]").hidden = !canAdminister;
    const productForm = document.querySelector("[data-product-form]");
    if (canAdminister) productForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(productForm));
      const message = document.querySelector("[data-product-message]");
      try {
        await api("/api/company/products", { method: "POST", body: JSON.stringify({ name: data.name, description: data.description, priceCents: Math.round(Number(data.price) * 100), unitWeightKg: Number(data.unitWeightKg) }) });
        productForm.reset();
        showMessage(message, "Produto cadastrado.", "success");
        await loadProducts(canAdminister);
      } catch (error) { showMessage(message, error.message); }
    });

    const courierForm = document.querySelector("[data-courier-form]");
    if (canAdminister) courierForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const body = Object.fromEntries(new FormData(courierForm));
      const message = document.querySelector("[data-courier-message]");
      try {
        await api("/api/company/couriers", { method: "POST", body: JSON.stringify(body) });
        courierForm.reset();
        showMessage(message, "Motoboy vinculado à empresa.", "success");
        await loadCouriers();
      } catch (error) { showMessage(message, error.message); }
    });

    const freightConfigForm = document.querySelector("[data-freight-config-form]");
    if (canAdminister) freightConfigForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const message = document.querySelector("[data-freight-config-message]");
      try {
        const freightConfig = Object.fromEntries(new FormData(freightConfigForm));
        const result = await api("/api/company/freight-config", { method: "PATCH", body: JSON.stringify(freightConfig) });
        Object.entries(result.freightConfig).forEach(([field, value]) => { freightConfigForm.elements[field].value = value; });
        showMessage(message, "Parâmetros tarifários atualizados.", "success");
      } catch (error) { showMessage(message, error.message); }
    });
    if (canAdminister) document.querySelector("[data-company-user-form]").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const message = document.querySelector("[data-company-user-message]");
      try {
        await api("/api/company/users", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
        form.reset();
        showMessage(message, "Usuário cadastrado.", "success");
        await loadCompanyUsers();
      } catch (error) { showMessage(message, error.message); }
    });
    await Promise.all([
      loadProducts(canAdminister),
      ...(canAdminister ? [loadCouriers(), loadFreightConfig(), loadCompanyUsers()] : []),
      setupCompanyDrafts({ api, money, escapeHtml, showMessage }),
      setupDeliveryPanel({ role: "company", user, api, escapeHtml, showMessage, money }),
      setupOrderChat({ role: "company", api, escapeHtml, showMessage }),
    ]).catch(console.error);
  }

  async function setupCourier(user) {
    const button = document.querySelector("[data-availability-toggle]");
    const title = document.querySelector("[data-availability-title]");
    const message = document.querySelector("[data-availability-message]");
    let { isOnline } = await api("/api/courier/availability");
    const render = () => {
      title.textContent = isOnline ? "Você está online" : "Você está offline";
      button.textContent = isOnline ? "Ficar offline" : "Ficar online";
      button.disabled = false;
      title.dataset.online = String(isOnline);
      button.classList.toggle("button-outline", isOnline);
      button.classList.toggle("button-dark", !isOnline);
    };
    render();
    button.addEventListener("click", async () => {
      button.disabled = true;
      message.hidden = true;
      try {
        ({ isOnline } = await api("/api/courier/availability", { method: "PATCH", body: JSON.stringify({ isOnline: !isOnline }) }));
        document.dispatchEvent(new Event("ermes:delivery-changed"));
      } catch (error) {
        showMessage(message, error.message);
      } finally {
        render();
      }
    });
    await setupDeliveryPanel({ role: "courier", user, api, escapeHtml, showMessage, money });
  }

  async function setupDefaultAddress() {
    const form = document.querySelector("[data-default-address-form]");
    bindPostalLookup(form, { api });
    const message = document.querySelector("[data-default-address-message]");
    const button = document.querySelector("[data-default-address-submit]");
    let isReady = false;
    let isSaving = false;
    const setFormState = ({ disabled, busy, buttonText }) => {
      form.setAttribute("aria-busy", String(busy));
      Array.from(form.elements).forEach((element) => { element.disabled = disabled; });
      button.textContent = buttonText;
    };
    const fillForm = (address) => {
      if (!address) return;
      Object.entries(address).forEach(([field, value]) => { form.elements[field].value = value; });
    };

    setFormState({ disabled: true, busy: true, buttonText: "Carregando endereço…" });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!isReady || isSaving) return;
      message.hidden = true;
      if (!form.reportValidity()) return;
      const address = Object.fromEntries(new FormData(form));
      isSaving = true;
      setFormState({ disabled: true, busy: true, buttonText: "Salvando…" });
      try {
        const result = await api("/api/client/default-address", { method: "PUT", body: JSON.stringify(address) });
        fillForm(result.defaultAddress);
        document.dispatchEvent(new CustomEvent("ermes:default-address-changed", {
          detail: { defaultAddress: result.defaultAddress },
        }));
        showMessage(message, "Endereço padrão salvo com sucesso.", "success");
      } catch (error) {
        showMessage(message, error.message);
      } finally {
        isSaving = false;
        setFormState({ disabled: false, busy: false, buttonText: "Salvar endereço" });
      }
    });

    try {
      const { defaultAddress } = await api("/api/client/default-address");
      fillForm(defaultAddress);
      isReady = true;
      setFormState({ disabled: false, busy: false, buttonText: "Salvar endereço" });
    } catch (error) {
      showMessage(message, `Não foi possível carregar o endereço. Recarregue a página antes de salvar. ${error.message}`);
      setFormState({ disabled: true, busy: false, buttonText: "Endereço indisponível" });
    }
  }

  async function setupClient(user) {
    const dependencies = { api, money, escapeHtml, showMessage, user };
    await Promise.all([
      setupDefaultAddress(),
      setupClientCatalog(dependencies),
      setupClientDrafts(dependencies),
      setupClientPayments(dependencies),
      setupDeliveryPanel({ role: "client", user, api, escapeHtml, showMessage, money }),
      setupOrderChat({ role: "client", api, escapeHtml, showMessage }),
    ]);
  }

  async function main() {
    masks();
    const { user } = await api("/api/auth/me");
    if (!user) return window.location.replace("login.html");
    document.querySelector("[data-user-name]").textContent = user.fullName;
    document.querySelector("[data-role-label]").textContent = {
      client: "Painel do cliente",
      company: user.companyProfile === "RESPONSAVEL" ? "Painel da empresa · Responsável" : "Painel da atendente",
      courier: "Painel do motoboy",
    }[user.role] || "Painel";
    setupDashboardNavigation(user);
    if (user.role === "company") await setupCompany(user);
    if (user.role === "courier") await setupCourier(user);
    if (user.role === "client") await setupClient(user);
  }

  document.querySelector("[data-logout]").addEventListener("click", async () => {
    document.dispatchEvent(new Event("ermes:logout"));
    sessionEvents.announce("logout-start");
    await api("/api/auth/logout", { method: "POST", body: "{}" }).catch(() => {});
    sessionEvents.announce("logout-complete");
    window.location.replace("login.html");
  }, { once: true });
  main().catch((error) => {
    console.error(error);
    window.location.replace("login.html");
  });
})();
