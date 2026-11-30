const menus = {
  client: [
    ["entregas", "Entregas", "package"], ["chat", "Chat", "chat"],
    ["pagamento", "Pagamento", "wallet"], ["pedidos", "Pedidos", "clipboard"],
    ["catalogo", "Catálogo", "store"], ["carrinho", "Carrinho", "cart"], ["endereco", "Endereço", "pin"],
  ],
  company: [
    ["frete", "Frete", "calculator"], ["chat", "Chat", "chat"], ["pedidos", "Pedidos", "clipboard"],
    ["catalogo", "Catálogo", "store"], ["motoboys", "Motoboys", "bike"],
    ["usuarios", "Usuários", "people"], ["entregas", "Entregas", "package"],
  ],
  courier: [
    ["visao-geral", "Visão geral", "grid"], ["atual", "Entrega atual", "bike"],
    ["disponiveis", "Entregas disponíveis", "package"], ["historico", "Histórico", "clock"],
    ["remuneracoes", "Remunerações", "wallet"],
  ],
};

const icons = {
  package: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm-8 4.5 8 4.5 8-4.5M12 12v9"/>',
  chat: '<path d="M20 11a7 7 0 0 1-7 7H6l-3 3v-8a7 7 0 0 1 7-7h3a7 7 0 0 1 7 5Z"/><path d="M8 11h7m-7 4h4"/>',
  wallet: '<path d="M4 6h14a2 2 0 0 1 2 2v10H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm16 4h-6a2 2 0 0 0 0 4h6m-5-2h1"/>',
  clipboard: '<rect x="5" y="5" width="14" height="16" rx="2"/><path d="M9 5V3h6v2m-6 5h6m-6 4h6m-6 4h4"/>',
  store: '<path d="M3 9h18l-2-5H5L3 9Zm2 0v11h14V9m-9 11v-5h4v5M3 9v2a2 2 0 0 0 4 0 2 2 0 0 0 4 0 2 2 0 0 0 4 0 2 2 0 0 0 4 0 2 2 0 0 0 2-2"/>',
  cart: '<path d="M3 4h2l2.5 11h11L21 7H6"/><circle cx="9" cy="19" r="1"/><circle cx="18" cy="19" r="1"/>',
  pin: '<path d="M19 10c0 5-7 10-7 10s-7-5-7-10a7 7 0 1 1 14 0Z"/><circle cx="12" cy="10" r="2"/>',
  calculator: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8m-8 4h1m3 0h1m3 0h1m-9 4h1m3 0h1m3 0h1"/>',
  bike: '<circle cx="5" cy="16" r="3"/><circle cx="19" cy="16" r="3"/><path d="m5 16 5-7 3 7h-8m14 0-4-10h3M8 9h4"/>',
  people: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2m1-15a3 3 0 0 1 0 6m1 3a5 5 0 0 1 4 4v2"/>',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
  logout: '<path d="M10 4H5v16h5m-1-8h12m-4-4 4 4-4 4"/>',
};

function icon(name) {
  return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
}

export function setupDashboardNavigation(user) {
  const options = menus[user.role] || [];
  const entries = options.filter(([key]) => user.role !== "company" || user.companyProfile === "RESPONSAVEL"
    || ["chat", "pedidos", "catalogo", "entregas"].includes(key));
  const allowed = new Map(entries.map(([key, label]) => [`${user.role}-${key}`, label]));
  const menu = document.querySelector("[data-dashboard-menu]");
  const title = document.querySelector("[data-dashboard-title]");
  const toggle = document.querySelector("[data-dashboard-toggle]");
  const sections = document.querySelectorAll("[data-dashboard-section]");
  menu.innerHTML = entries.map(([key, label, graphic]) => {
    const count = key === "carrinho"
      ? '<span class="dashboard-cart-count" data-dashboard-cart-count aria-hidden="true" hidden></span>' : "";
    return `<button type="button" data-dashboard-target="${user.role}-${key}">${icon(graphic)}<span>${label}</span>${count}</button>`;
  }).join("");
  const logout = document.querySelector("[data-logout]");
  logout.innerHTML = `${icon("logout")}<span>Sair</span>`;

  const setMenu = (open) => toggle.setAttribute("aria-expanded", String(open));
  let selected;
  function show(key, focus = false) {
    if (!allowed.has(key)) return;
    sections.forEach((section) => { section.hidden = section.dataset.dashboardSection !== key; });
    menu.querySelectorAll("button").forEach((button) => {
      if (button.dataset.dashboardTarget === key) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    title.textContent = allowed.get(key);
    setMenu(false);
    if (focus) {
      title.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
    selected = key;
  }

  toggle.addEventListener("click", () => setMenu(toggle.getAttribute("aria-expanded") !== "true"));
  document.querySelector(".dashboard-sidebar").addEventListener("keydown", (event) => {
    if (event.key === "Escape" && toggle.getAttribute("aria-expanded") === "true") {
      setMenu(false);
      toggle.focus();
    }
  });
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-dashboard-target]");
    if (button) show(button.dataset.dashboardTarget, true);
  });
  document.addEventListener("ermes:courier-accepted", () => {
    if (selected === "courier-disponiveis") show("courier-atual", true);
  });
  if (allowed.size) show(allowed.keys().next().value);
  else title.textContent = "Seu painel";
}
