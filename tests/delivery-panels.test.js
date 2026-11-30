import test from "node:test";
import assert from "node:assert/strict";
import { formatMoney, setupDeliveryPanel } from "../public/js/delivery-panels.js";

function element() {
  const listeners = new Map();
  return {
    hidden: false, disabled: false, innerHTML: "", textContent: "", dataset: {},
    addEventListener(type, listener) { listeners.set(type, listener); },
    listener(type) { return listeners.get(type); },
  };
}

function panelFixture({ courierFinancial = false, courierHistory = false } = {}) {
  const elements = new Map([
    ["[data-delivery-list]", element()], ["[data-delivery-detail]", element()],
    ["[data-delivery-message]", element()], ["[data-delivery-reload]", element()],
  ]);
  if (courierFinancial) elements.set("[data-courier-financial]", element());
  if (courierHistory) elements.set("[data-courier-history]", element());
  return { panel: { hidden: true, querySelector: (selector) => elements.get(selector) }, elements };
}

test("composição comercial mostra snapshots aos perfis autorizados e oculta valores do motoboy", async () => {
  const commercial = { items: [{ name: "Produto <A>", nameSource: "historical", quantity: 2,
    unitPriceCents: 1250, subtotalCents: 2500 }], productsTotalCents: 2500,
  freightTotalCents: null };
  for (const role of ["client", "company"]) {
    const html = await renderedDelivery(role, { ...delivery, commercial });
    assert.match(html, /Produto &lt;A&gt;/);
    assert.match(html, /nome preservado no Pedido/);
    assert.match(html, /R\$\u00a012,50/);
    assert.match(html, /R\$\u00a025,00/);
    assert.match(html, /Frete:<\/strong> sem valor preservado/);
    assert.doesNotMatch(html, /Produto <A>/);
  }
  const courier = await renderedDelivery("courier", { ...delivery, commercial });
  assert.doesNotMatch(courier, /Produto &lt;A&gt;|Composição do Pedido|R\$\u00a012,50/);
});

test("composição diferencia nome atual de catálogo e nome indisponível no histórico", async () => {
  const commercial = { items: [
    { name: "Atual <B>", nameSource: "catalog_reference", quantity: 1, unitPriceCents: 500, subtotalCents: 500 },
    { name: null, nameSource: "unavailable", quantity: 2, unitPriceCents: 300, subtotalCents: 600 },
  ], productsTotalCents: 1100, freightTotalCents: 0 };
  const html = await renderedDelivery("company", { ...delivery, commercial });
  assert.match(html, /Atual &lt;B&gt; \(nome atual do catálogo; nome histórico não preservado\)/);
  assert.match(html, /Nome indisponível no histórico/);
  assert.match(html, /Frete:<\/strong> R\$\u00a00,00/);
  assert.doesNotMatch(html, /Atual <B>/);
});

test("histórico do motoboy fica acessível offline sem reabrir dados geográficos", async () => {
  const { panel, elements } = panelFixture({ courierHistory: true });
  const originalDocument = globalThis.document;
  globalThis.document = { querySelector: () => panel, addEventListener() {} };
  const entry = { deliveryId: 27, orderId: 31, companyName: "Empresa <B>",
    participationResult: "completed",
    attempts: [{ attemptNumber: 1, status: "completed", startedAt: "2026-11-01", endedAt: "2026-11-02", endReason: null }],
    events: [{ eventType: "delivery_completed", occurredAt: "2026-11-02" }],
    financial: { status: "registered", entries: [{ amountCents: 701, reason: "delivery_completed",
      occurredAt: "2026-11-02" }], totalReceivedCents: 701 } };
  try {
    await setupDeliveryPanel({ role: "courier",
      api: async (path) => ({
        "/api/courier/deliveries/available": { deliveries: [] },
        "/api/courier/deliveries/current": { delivery: null },
        "/api/courier/availability": { isOnline: false },
        "/api/courier/deliveries/history": { deliveries: [entry] },
        "/api/courier/financial-entries": { entries: [], totalReceivedCents: 0 },
      })[path],
      escapeHtml: (value) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      showMessage() {},
    });
    const history = elements.get("[data-courier-history]");
    assert.match(history.innerHTML, /Entrega #27 · Pedido #31/);
    history.listener("click")({ target: { closest: () => ({ dataset: { historyId: "27" } }) } });
    assert.match(history.innerHTML, /Resultado da participação:<\/strong> Concluída/);
    assert.match(history.innerHTML, /Empresa &lt;B&gt;/);
    assert.match(history.innerHTML, /R\$\u00a07,01/);
    assert.doesNotMatch(history.innerHTML, /tracking|latitude|longitude|Empresa <B>/);
  } finally { globalThis.document = originalDocument; }
});

const delivery = {
  id: 8, orderId: 12, status: "available", invalidCodeAttempts: 0,
  company: { id: 2, name: "Empresa" }, courier: null, events: [],
};

async function renderedDelivery(role, selected) {
  const { panel, elements } = panelFixture();
  const originalDocument = globalThis.document;
  globalThis.document = { querySelector: () => panel, addEventListener() {} };
  try {
    await setupDeliveryPanel({ role,
      api: async (path) => {
        if (path.endsWith("/availability")) return { isOnline: true };
        if (path.endsWith("/financial-entries")) return { entries: [], totalReceivedCents: 0 };
        if (path.endsWith("/available")) return { deliveries: [] };
        if (path.endsWith("/deliveries")) return { deliveries: [selected] };
        return { delivery: selected };
      },
      escapeHtml: (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      showMessage() {},
    });
    elements.get("[data-delivery-list]").listener("click")({
      target: { closest: () => ({ dataset: { deliveryId: String(selected.id) } }) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    return elements.get("[data-delivery-detail]").innerHTML;
  } finally { globalThis.document = originalDocument; }
}

test("motoboy vê complemento e ponto de coleta também durante o retorno", async () => {
  for (const status of ["heading_to_pickup", "returning", "awaiting_return_confirmation"]) {
    const html = await renderedDelivery("courier", { ...delivery, status,
      destination: { street: "Rua X", number: "123", complement: "Apartamento 905", neighborhood: "Bairro Y", city: "Salvador", state: "BA" },
      pickupAddress: { street: "Rua da Coleta", number: "7", complement: "<Portaria>" },
    });
    assert.match(html, /Rua X, 123, Apartamento 905, Bairro Y, Salvador, BA/);
    assert.match(html, /Ponto de coleta \/ devolução:<\/strong> Rua da Coleta, 7, &lt;Portaria&gt;/);
    assert.doesNotMatch(html, /<Portaria>/);
  }
});

test("painel não inventa complemento nem origem ausentes", async () => {
  const html = await renderedDelivery("courier", { ...delivery, status: "returning",
    destination: { street: "Rua X", number: "123", complement: "" }, pickupAddress: {},
  });
  assert.match(html, /Destino:<\/strong> Rua X, 123<\/p>/);
  assert.doesNotMatch(html, /Ponto de coleta|Apartamento|undefined|null/);
});

test("ações são isoladas por papel em todos os estados operacionais", async () => {
  const courierActions = {
    available: ["accept"], heading_to_pickup: ["arrive-pickup", "fail"],
    awaiting_pickup: ["collect", "fail"], in_transit: ["arrive-destination", "fail"],
    awaiting_confirmation: ["fail", "confirm", "occurrences"], returning: ["report-return"],
    awaiting_return_confirmation: [], completed: [], cancelled: [], returned: [],
  };
  for (const [status, expectedCourier] of Object.entries(courierActions)) {
    for (const role of ["client", "company", "courier"]) {
      const expected = role === "courier" ? expectedCourier
        : role === "client" ? (["available", "heading_to_pickup", "awaiting_pickup", "in_transit", "awaiting_confirmation"].includes(status) ? ["cancel"] : [])
          : ["available", "heading_to_pickup", "awaiting_pickup"].includes(status) ? ["adjustment-edit", "product-unavailable"]
            : status === "awaiting_return_confirmation" ? ["confirm-return"] : [];
      const eligible = ["available", "heading_to_pickup", "awaiting_pickup"].includes(status);
      const html = await renderedDelivery(role, {
        ...delivery, status, canPropose: eligible, canCloseUnavailable: eligible,
      });
      assert.deepEqual([...html.matchAll(/data-delivery-action="([^"]+)"/g)].map((match) => match[1]), expected, `${role}: ${status}`);
    }
  }
});

test("painel não oferece problema genérico de endereço antes da classificação 0.2", async () => {
  const html = await renderedDelivery("courier", { ...delivery, status: "awaiting_confirmation" });
  assert.match(html, /recipient_absent/);
  assert.match(html, /recipient_refused/);
  assert.doesNotMatch(html, /address_problem|Endereço informado incorreto/);
});

test("cliente recupera e visualiza o código ao reabrir o detalhe da entrega", async () => {
  const { panel, elements } = panelFixture();
  const originalDocument = globalThis.document;
  globalThis.document = {
    querySelector: () => panel,
    addEventListener() {},
  };
  try {
    await setupDeliveryPanel({
      role: "client",
      api: async (path) => path === "/api/client/deliveries"
        ? { deliveries: [delivery] }
        : { delivery: { ...delivery, confirmationCode: "042731", financial: {
          paymentStatus: "paid", refundStatus: "partial", paidAt: "2026-10-01 10:00:00",
          paidItemsCents: 2000, paidFreightCents: 1001, paidTotalCents: 3001,
          refunds: [{ component: "products", amountCents: 2000 },
            { component: "freight", amountCents: 501 }],
          refundedTotalCents: 2501, pending: [],
        } } },
      escapeHtml: (value) => String(value),
      showMessage() {},
    });
    elements.get("[data-delivery-list]").listener("click")({
      target: { closest: () => ({ dataset: { deliveryId: "8" } }) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(elements.get("[data-delivery-detail]").innerHTML, /Código de confirmação/);
    assert.match(elements.get("[data-delivery-detail]").innerHTML, /042731/);
    assert.match(elements.get("[data-delivery-detail]").innerHTML, /Total reembolsado/);
    assert.match(elements.get("[data-delivery-detail]").innerHTML, /R\$\u00a025,01/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("motoboy offline visualiza a entrega disponível sem receber ação de aceite habilitada", async () => {
  const { panel, elements } = panelFixture();
  const originalDocument = globalThis.document;
  globalThis.document = {
    querySelector: () => panel,
    addEventListener() {},
  };
  try {
    await setupDeliveryPanel({
      role: "courier",
      api: async (path) => ({
        "/api/courier/deliveries/available": { deliveries: [delivery] },
        "/api/courier/deliveries/current": { delivery: null },
        "/api/courier/availability": { isOnline: false },
      })[path],
      escapeHtml: (value) => String(value),
      showMessage() {},
    });
    elements.get("[data-delivery-list]").listener("click")({
      target: { closest: () => ({ dataset: { deliveryId: "8" } }) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const html = elements.get("[data-delivery-detail]").innerHTML;
    assert.match(html, /Aceite indisponível/);
    assert.match(html, /data-delivery-action="accept" disabled/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("motoboy visualiza a própria atribuição e veículo depois do aceite", async () => {
  const { panel, elements } = panelFixture();
  const originalDocument = globalThis.document;
  const currentDelivery = {
    ...delivery,
    status: "heading_to_pickup",
    courier: {
      fullName: "Motoboy Teste",
      vehicleType: "motorcycle",
      vehicleIdentifier: "Moto vermelha",
      plate: "ABC1D23",
    },
  };
  globalThis.document = {
    querySelector: () => panel,
    addEventListener() {},
  };
  try {
    await setupDeliveryPanel({
      role: "courier",
      api: async (path) => ({
        "/api/courier/deliveries/available": { deliveries: [] },
        "/api/courier/deliveries/current": { delivery: currentDelivery },
        "/api/courier/availability": { isOnline: true },
      })[path],
      escapeHtml: (value) => String(value),
      showMessage() {},
    });
    elements.get("[data-delivery-list]").listener("click")({
      target: { closest: () => ({ dataset: { deliveryId: "8" } }) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const html = elements.get("[data-delivery-detail]").innerHTML;
    assert.match(html, /Motoboy:<\/strong> Motoboy Teste/);
    assert.match(html, /motorcycle · Moto vermelha · ABC1D23/);
    assert.doesNotMatch(html, /Ainda não atribuído/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("falha da projeção financeira não bloqueia painel do motoboy e é escapada", async () => {
  const { panel, elements } = panelFixture({ courierFinancial: true });
  const originalDocument = globalThis.document;
  globalThis.document = {
    querySelector: () => panel,
    addEventListener() {},
  };
  const escapeHtml = (value) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  try {
    await setupDeliveryPanel({
      role: "courier",
      api: async (path) => {
        if (path === "/api/courier/financial-entries") throw new Error("<falha financeira>");
        return ({
          "/api/courier/deliveries/available": { deliveries: [delivery] },
          "/api/courier/deliveries/current": { delivery: null },
          "/api/courier/availability": { isOnline: true },
        })[path];
      },
      escapeHtml,
      showMessage() {},
    });
    assert.match(elements.get("[data-delivery-list]").innerHTML, /Entrega #8/);
    const financial = elements.get("[data-courier-financial]").innerHTML;
    assert.match(financial, /R\$\u00a00,00/);
    assert.match(financial, /&lt;falha financeira&gt;/);
    assert.doesNotMatch(financial, /<falha financeira>/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("empresa visualiza projeção vazia e pendência financeira escapada", async () => {
  const { panel, elements } = panelFixture();
  const originalDocument = globalThis.document;
  globalThis.document = {
    querySelector: () => panel,
    addEventListener() {},
  };
  const escapeHtml = (value) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  try {
    await setupDeliveryPanel({
      role: "company",
      api: async (path) => path === "/api/company/deliveries"
        ? { deliveries: [delivery] }
        : { delivery: { ...delivery, financial: {
          distributions: [], totalReceivedCents: 0, pending: ["<pendente>"],
        } } },
      escapeHtml,
      showMessage() {},
    });
    elements.get("[data-delivery-list]").listener("click")({
      target: { closest: () => ({ dataset: { deliveryId: "8" } }) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const html = elements.get("[data-delivery-detail]").innerHTML;
    assert.match(html, /Nenhuma parcela registrada/);
    assert.match(html, /R\$\u00a00,00/);
    assert.match(html, /&lt;pendente&gt;/);
    assert.doesNotMatch(html, /<pendente>/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("cliente distingue frete desconhecido de zero e ausência de reembolso", async () => {
  const { panel, elements } = panelFixture();
  const originalDocument = globalThis.document;
  globalThis.document = {
    querySelector: () => panel,
    addEventListener() {},
  };
  try {
    await setupDeliveryPanel({
      role: "client",
      api: async (path) => path === "/api/client/deliveries"
        ? { deliveries: [delivery] }
        : { delivery: { ...delivery, financial: {
          paymentStatus: "paid", refundStatus: "none", paidAt: "2026-10-01 10:00:00",
          paidItemsCents: 2000, paidFreightCents: null, paidTotalCents: 2000,
          refunds: [], refundedTotalCents: 0, pending: ["freight_amount_unavailable"],
        } } },
      escapeHtml: (value) => String(value),
      showMessage() {},
    });
    elements.get("[data-delivery-list]").listener("click")({
      target: { closest: () => ({ dataset: { deliveryId: "8" } }) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const html = elements.get("[data-delivery-detail]").innerHTML;
    assert.match(html, /frete sem valor preservado/);
    assert.match(html, /Nenhum reembolso registrado/);
    assert.match(html, /Sem reembolso/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test('painéis representam espera de revalidação sem ações incompatíveis', async () => {
  for (const role of ['company', 'courier', 'client']) {
    const html = await renderedDelivery(role, { ...delivery, status: 'awaiting_revalidation' });
    assert.match(html, /Aguardando revalidação pela empresa/);
    assert.doesNotMatch(html, /data-delivery-action=/);
  }
});


test("painéis do ajuste mostram ações comerciais apenas ao cliente e bloqueio ao motoboy", async () => {
  const snapshot = { subtotalCents: 100, freightTotalCents: null, weightKg: 1,
    items: [{ name: "<Produto>", quantity: 1, unitPriceCents: 100 }] };
  const selected = { ...delivery, status: "awaiting_pickup", collectionBlocked: true,
    adjustment: { id: 9, state: "pending", differenceCents: 1, requiresPayment: false,
      original: snapshot, proposed: { ...snapshot, subtotalCents: 101 } } };
  const company = await renderedDelivery("company", selected);
  assert.match(company, /Aguardando decisão do cliente/);
  assert.doesNotMatch(company, /data-delivery-action=/);
  const client = await renderedDelivery("client", selected);
  assert.match(client, /Composição original/);
  assert.match(client, /Composição proposta/);
  assert.match(client, /&lt;Produto&gt;/);
  assert.match(client, /adjustment-accept/);
  assert.match(client, /adjustment-reject/);
  assert.match(client, /data-delivery-action="cancel"/);
  const payment = await renderedDelivery("client", { ...selected,
    adjustment: { ...selected.adjustment, state: "awaiting_payment", requiresPayment: true } });
  assert.match(payment, /adjustment-pay/);
  assert.doesNotMatch(payment, /adjustment-accept|adjustment-reject/);
  assert.match(payment, /data-delivery-action="cancel"/);
  const courier = await renderedDelivery("courier", selected);
  assert.match(courier, /Coleta bloqueada/);
  assert.doesNotMatch(courier, /data-delivery-action=|Produto|Composição/);
});

test("o painel preserva os centavos em valores comuns, negativos e no limite seguro", async () => {
  for (const [cents, expected] of [
    [0, "R$ 0,00"], [1, "R$ 0,01"], [-1, "-R$ 0,01"], [123456, "R$ 1.234,56"],
    [-123456, "-R$ 1.234,56"], [Number.MAX_SAFE_INTEGER, "R$ 90.071.992.547.409,91"],
  ]) {
    assert.equal(formatMoney(cents).replaceAll("\u00a0", " "), expected);
  }
  const snapshot = { subtotalCents: Number.MAX_SAFE_INTEGER, weightKg: 1, freightTotalCents: null,
    items: [{ name: "Produto", quantity: 1, unitPriceCents: Number.MAX_SAFE_INTEGER }] };
  for (const differenceCents of [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
    const html = await renderedDelivery("client", { ...delivery, collectionBlocked: true,
      adjustment: { state: "pending", differenceCents, original: snapshot, proposed: snapshot } });
    assert.match(html, /Subtotal R\$\u00a090\.071\.992\.547\.409,91/);
    assert.match(html, new RegExp(differenceCents > 0 ? "Acréscimo de " : "Reembolso de "));
    const label = differenceCents > 0 ? "Acréscimo" : "Reembolso";
    assert.ok(html.includes(`${label} de R$\u00a090.071.992.547.409,91`));
  }
});

test("empresa usa elegibilidade do backend mesmo quando a Entrega voltou a disponível", async () => {
  for (const status of ["available", "in_transit"]) {
    const html = await renderedDelivery("company", {
      ...delivery, status, canPropose: false, canCloseUnavailable: false,
    });
    assert.doesNotMatch(html, /data-delivery-action="(?:adjustment-edit|product-unavailable)"/);
  }
  const unpaid = await renderedDelivery("company", {
    ...delivery, canPropose: false, canCloseUnavailable: true,
  });
  assert.match(unpaid, /product-unavailable/);
  assert.doesNotMatch(unpaid, /data-delivery-action="adjustment-edit"/);
});

test("proposta aceita e depois cancelada preserva a decisão no painel", async () => {
  const snapshot = { subtotalCents: 100, weightKg: 1, freightTotalCents: null, items: [] };
  const html = await renderedDelivery("client", { ...delivery, status: "cancelled",
    adjustment: { state: "cancelled", decision: "accepted", requiresPayment: false,
      differenceCents: 1, original: snapshot, proposed: snapshot } });
  assert.match(html, /Encerrada pelo cancelamento voluntário do pedido após aceite/);
  assert.doesNotMatch(html, /data-delivery-action=/);
});

test("operação pendente bloqueia apenas a mesma Entrega e ambas atualizam o painel", async () => {
  const { panel, elements } = panelFixture();
  const detail = elements.get("[data-delivery-detail]");
  let html = "";
  let renderedButtons = [];
  Object.defineProperty(detail, "innerHTML", {
    get: () => html,
    set(value) {
      html = value;
      renderedButtons = [...value.matchAll(/data-delivery-action="([^"]+)"/g)]
        .map(([, action]) => ({ dataset: { deliveryAction: action }, disabled: false }));
    },
  });
  detail.querySelectorAll = () => renderedButtons;
  const first = { ...delivery, id: 8 };
  const second = { ...delivery, id: 9, orderId: 13 };
  const deliveries = [first, second];
  const posts = [];
  const pending = new Map();
  const messages = [];
  const message = elements.get("[data-delivery-message]");
  const originalDocument = globalThis.document;
  globalThis.document = { querySelector: () => panel, addEventListener() {} };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  try {
    await setupDeliveryPanel({ role: "client",
      api: async (path, options) => {
        if (options?.method === "POST") {
          posts.push(path);
          return new Promise((resolve, reject) => pending.set(path, { resolve, reject }));
        }
        if (path === "/api/client/deliveries") return { deliveries };
        return { delivery: deliveries.find(({ id }) => path.endsWith(`/${id}`)) };
      },
      escapeHtml: String, showMessage: (_node, value) => {
        messages.push(value);
        message.textContent = value;
        message.hidden = false;
      },
    });
    const select = async (id) => {
      elements.get("[data-delivery-list]").listener("click")({ target: {
        closest: () => ({ dataset: { deliveryId: String(id) } }),
      } });
      await flush();
    };
    const click = () => {
      const button = renderedButtons.find(({ dataset }) => dataset.deliveryAction === "cancel");
      assert.ok(button);
      return detail.listener("click")({ target: { closest: () => button } });
    };
    await select(8);
    const firstAction = click();
    await flush();
    await click();
    assert.deepEqual(posts, ["/api/client/deliveries/8/cancel"]);
    await select(9);
    const secondAction = click();
    await flush();
    assert.deepEqual(posts, ["/api/client/deliveries/8/cancel", "/api/client/deliveries/9/cancel"]);
    await click();
    assert.equal(posts.length, 2);
    deliveries[0] = { ...first, status: "cancelled" };
    pending.get(posts[0]).resolve({ delivery: deliveries[0] });
    await firstAction;
    assert.match(detail.innerHTML, /Entrega #9/);
    assert.equal(renderedButtons[0].disabled, true);
    pending.get(posts[1]).reject(new Error("falha simulada"));
    await secondAction;
    assert.match(messages.at(-1), /Entrega #9: falha simulada/);
    assert.match(detail.innerHTML, /Entrega #9/);
    assert.equal(renderedButtons[0].disabled, false);
    await select(8);
    assert.match(message.textContent, /Entrega #8: operação registrada/);
    await select(9);
    assert.match(message.textContent, /Entrega #9: falha simulada/);
  } finally { globalThis.document = originalDocument; }
});

test("respostas tardias preservam o aviso da Entrega selecionada em ambas as ordens", async () => {
  for (const [resultA, resultB] of [["success", "failure"], ["failure", "success"]]) {
    const { panel, elements } = panelFixture();
    const detail = elements.get("[data-delivery-detail]");
    detail.querySelectorAll = () => [];
    const message = elements.get("[data-delivery-message]");
    const first = { ...delivery, id: 8 };
    const second = { ...delivery, id: 9, orderId: 13 };
    const deliveries = [first, second];
    const pending = new Map();
    const originalDocument = globalThis.document;
    globalThis.document = { querySelector: () => panel, addEventListener() {} };
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    try {
      await setupDeliveryPanel({ role: "client",
        api: async (path, options) => {
          if (options?.method === "POST") return new Promise((resolve, reject) => {
            pending.set(path, { resolve, reject });
          });
          if (path === "/api/client/deliveries") return { deliveries };
          return { delivery: deliveries.find(({ id }) => path.endsWith(`/${id}`)) };
        },
        escapeHtml: String, showMessage: (_node, value) => {
          message.textContent = value;
          message.hidden = false;
        },
      });
      const select = async (id) => {
        elements.get("[data-delivery-list]").listener("click")({ target: {
          closest: () => ({ dataset: { deliveryId: String(id) } }),
        } });
        await flush();
      };
      const click = () => detail.listener("click")({ target: {
        closest: () => ({ dataset: { deliveryAction: "cancel" }, disabled: false }),
      } });
      await select(8);
      const actionA = click();
      await select(9);
      const actionB = click();
      await flush();
      const pathA = "/api/client/deliveries/8/cancel";
      const pathB = "/api/client/deliveries/9/cancel";
      if (resultB === "failure") pending.get(pathB).reject(new Error("Falha B"));
      else pending.get(pathB).resolve({ delivery: { ...second, status: "cancelled" } });
      await actionB;
      const noticeB = message.textContent;
      assert.match(noticeB, /Entrega #9/);
      if (resultA === "failure") pending.get(pathA).reject(new Error("Falha A"));
      else pending.get(pathA).resolve({ delivery: { ...first, status: "cancelled" } });
      await actionA;
      assert.equal(message.textContent, noticeB);
      assert.match(detail.innerHTML, /Entrega #9/);
      await select(8);
      assert.match(message.textContent, resultA === "failure" ? /Entrega #8: Falha A/
        : /Entrega #8: operação registrada/);
      await select(9);
      assert.equal(message.textContent, noticeB);
    } finally { globalThis.document = originalDocument; }
  }
});
