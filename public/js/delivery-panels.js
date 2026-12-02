import { mountDeliveryChat } from "./delivery-chat.js";
import { deliveryStatusLabel, formatDateTime, operationalEventLabel, vehicleLabel } from "./presentation.js";
import { mountDeliveryTracking } from "./delivery-tracking-view.js";

const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const terminalStatuses = new Set(["completed", "cancelled", "returned"]);

export function formatMoney(cents) {
  const amount = Number(cents);
  if (!Number.isSafeInteger(amount)) return currency.format(NaN);
  const absolute = BigInt(Math.abs(amount));
  const whole = absolute / 100n;
  const fraction = String(absolute % 100n).padStart(2, "0");
  const signedWhole = amount < 0 ? (whole === 0n ? -0 : -whole) : whole;
  return currency.formatToParts(signedWhole)
    .map((part) => part.type === "fraction" ? fraction : part.value).join("");
}

function address(value = {}) {
  return [value.street, value.number, value.complement, value.neighborhood, value.city, value.state, value.postalCode]
    .filter(Boolean).join(", ");
}

const pendingLabels = Object.freeze({
  freight_amount_unavailable: "O efeito sobre o frete aguarda um valor de frete legitimamente preservado.",
  freight_payment_reconciliation_required: "O frete preservado exige reconciliação com o histórico de pagamento.",
  freight_distribution_rule_undefined: "A divisão do frete deste cenário ainda não foi definida.",
  confirmation_failure_classification_required: "O reembolso aguarda a classificação da falha de confirmação pela empresa.",
  client_cancellation_before_pickup_refund_rule_undefined: "O histórico disponível não determina o reembolso deste cancelamento.",
});
const paymentStatusLabels = Object.freeze({
  pending: "Pendente", paid: "Pago",
});
const refundStatusLabels = Object.freeze({
  none: "Sem reembolso", partial: "Parcial", full: "Integral",
});

function financialDetails(role, financial, money, escapeHtml) {
  if (!financial) return "";
  if (role === "client") {
    const paidFreight = financial.paidFreightCents === null
      ? "sem valor preservado" : money(financial.paidFreightCents);
    const refunds = financial.refunds.length
      ? financial.refunds.map((entry) => `<li>${entry.component === "products" ? "Produtos" : "Frete"}: <strong>${money(entry.amountCents)}</strong></li>`).join("")
      : "<li>Nenhum reembolso registrado.</li>";
    return `<div class="delivery-financial"><h4>Financeiro</h4>
      <p class="form-copy"><strong>Situação:</strong> ${escapeHtml(paymentStatusLabels[financial.paymentStatus] || financial.paymentStatus)}</p>
      <p class="form-copy"><strong>Reembolso:</strong> ${escapeHtml(refundStatusLabels[financial.refundStatus] || financial.refundStatus)}</p>
      <p class="form-copy"><strong>Pagamento preservado:</strong> produtos ${financial.paidItemsCents === null ? "não registrado" : money(financial.paidItemsCents)} · frete ${paidFreight}</p>
      <ul>${refunds}</ul><p class="form-copy"><strong>Total reembolsado:</strong> ${money(financial.refundedTotalCents)}</p>
      ${financial.pending.map((item) => `<p class="form-copy">${escapeHtml(pendingLabels[item] || item)}</p>`).join("")}</div>`;
  }
  const distributions = financial.distributions.length
    ? financial.distributions.map((entry) => `<li>Frete: <strong>${money(entry.amountCents)}</strong></li>`).join("")
    : "<li>Nenhuma parcela registrada.</li>";
  return `<div class="delivery-financial"><h4>Financeiro</h4><ul>${distributions}</ul>
    <p class="form-copy"><strong>Total destinado a este perfil:</strong> ${money(financial.totalReceivedCents)}</p>
    ${financial.pending.map((item) => `<p class="form-copy">${escapeHtml(pendingLabels[item] || item)}</p>`).join("")}</div>`;
}

function commercialDetails(role, commercial, money, escapeHtml) {
  if (role === "courier" || !commercial) return "";
  const items = commercial.items.length ? commercial.items.map((item) => {
    const name = item.nameSource === "historical"
      ? `${escapeHtml(item.name)} (nome preservado no Pedido)`
      : item.nameSource === "catalog_reference"
        ? `${escapeHtml(item.name)} (nome atual do catálogo; nome histórico não preservado)`
        : "Nome indisponível no histórico";
    return `<li>${name} · ${item.quantity} × ${money(item.unitPriceCents)} = <strong>${money(item.subtotalCents)}</strong></li>`;
  }).join("")
    : '<li>Itens históricos indisponíveis.</li>';
  return `<section class="delivery-commercial"><h4>Composição do Pedido</h4><ul>${items}</ul>
    <p class="form-copy"><strong>Total dos produtos:</strong> ${money(commercial.productsTotalCents)}</p>
    <p class="form-copy"><strong>Frete:</strong> ${commercial.freightTotalCents === null
    ? "sem valor preservado" : money(commercial.freightTotalCents)}</p></section>`;
}

const attemptLabels = Object.freeze({
  active: "Em execução", returning: "Em retorno", completed: "Concluída",
  closed_unsuccessfully: "Encerrada sem sucesso",
});
const participationLabels = Object.freeze({
  completed: "Concluída", unsuccessful: "Encerrada sem sucesso",
  failed_before_pickup: "Falha antes da coleta",
  cancelled_before_pickup: "Cancelada antes da coleta",
  participated: "Participação registrada",
});

function operationalHistoryDetails(item, money, escapeHtml) {
  const result = participationLabels[item.participationResult] || "Participação registrada";
  const attempts = item.attempts.map((attempt) => `<li>Tentativa #${attempt.attemptNumber}: ${escapeHtml(attemptLabels[attempt.status] || attempt.status)}
    · início ${escapeHtml(formatDateTime(attempt.startedAt))}${attempt.endedAt ? ` · fim ${escapeHtml(formatDateTime(attempt.endedAt))}` : ""}
    ${attempt.endReason ? ` · motivo ${escapeHtml(operationalEventLabel(attempt.endReason, "Encerramento registrado"))}` : ""}</li>`).join("");
  const events = item.events.map((event) => `<li>${escapeHtml(operationalEventLabel(event.eventType))} · ${escapeHtml(formatDateTime(event.occurredAt))}</li>`).join("");
  const entries = item.financial.entries.map((entry) => `<li>${money(entry.amountCents)} · ${escapeHtml(operationalEventLabel(entry.reason, "Lançamento registrado"))} · ${escapeHtml(formatDateTime(entry.occurredAt))}</li>`).join("");
  return `<h4>Entrega #${item.deliveryId} · Pedido #${item.orderId}</h4>
    <p class="form-copy">Empresa: ${escapeHtml(item.companyName)}</p>
    <p class="form-copy"><strong>Resultado da participação:</strong> ${escapeHtml(result)}</p>
    <h5>Minhas tentativas</h5><ul>${attempts || "<li>Nenhuma coleta nesta participação.</li>"}</ul>
    <h5>Meus eventos operacionais</h5><ul>${events}</ul>
    <h5>Remuneração registrada</h5><ul>${entries || "<li>Nenhuma parcela registrada.</li>"}</ul>
    ${entries ? `<p class="form-copy"><strong>Total registrado:</strong> ${money(item.financial.totalReceivedCents)}</p>` : ""}`;
}

const adjustmentLabels = {
  pending: "Aguardando decisão do cliente", awaiting_payment: "Aguardando pagamento da diferença",
  applied: "Aceita e aplicada", rejected: "Rejeitada pelo cliente",
  cancelled: "Encerrada pelo cancelamento voluntário do pedido",
};

function adjustmentDetails(role, delivery, money, escapeHtml) {
  if (role === "courier") return delivery.collectionBlocked
    ? '<p class="form-copy" role="status">Coleta bloqueada enquanto o ajuste comercial está em aberto.</p>' : "";
  const { adjustment, unavailability } = delivery;
  const closure = unavailability
    ? '<p class="form-copy">Pedido encerrado por indisponibilidade. Responsabilidade da empresa.</p>' : "";
  if (!adjustment) return closure;
  const composition = (label, snapshot) => `<h5>${label}</h5>
    <ul>${snapshot.items.map((item) => `<li>${item.quantity} × ${escapeHtml(item.name)} · ${money(item.unitPriceCents)} por unidade</li>`).join("")}</ul>
    <p class="form-copy">Subtotal ${money(snapshot.subtotalCents)} · ${snapshot.weightKg} kg · Frete ${snapshot.freightTotalCents === null ? "sem valor calculado" : money(snapshot.freightTotalCents)}</p>`;
  const delta = adjustment.differenceCents;
  const difference = delta === 0 ? "Sem diferença de preço"
    : delta > 0 ? `Acréscimo de ${money(delta)}` : `Reembolso de ${money(-delta)}`;
  const decisions = role !== "client" ? "" : adjustment.requiresPayment
    ? '<button type="button" class="button button-dark button-small" data-delivery-action="adjustment-pay">Confirmar pagamento simulado da diferença</button>'
    : adjustment.state === "pending"
      ? '<button type="button" class="button button-dark button-small" data-delivery-action="adjustment-accept">Aceitar proposta</button>'
        + '<button type="button" class="button button-outline button-small" data-delivery-action="adjustment-reject">Rejeitar proposta e encerrar</button>'
      : "";
  return `<section><h4>Ajuste por indisponibilidade</h4>
    <p class="form-copy">${adjustmentLabels[adjustment.state]}${adjustment.state === "cancelled" && adjustment.decision === "accepted"
      ? " após aceite da proposta" : ""} · ${difference}</p>
    ${composition("Composição original", adjustment.original)}
    ${composition("Composição proposta", adjustment.proposed)}
    <div class="delivery-actions">${decisions}</div>${closure}</section>`;
}

function actions(role, delivery, courierCanAccept) {
  if (role === "client" && ["available", "heading_to_pickup", "awaiting_pickup", "in_transit", "awaiting_confirmation"].includes(delivery.status)) {
    return '<button class="button button-outline button-small" data-delivery-action="cancel">Cancelar entrega</button>';
  }
  if (role === "client") return "";
  if (role === "company") {
    const propose = delivery.canPropose
      ? '<button type="button" class="button button-dark button-small" data-delivery-action="adjustment-edit">Propor ajuste por indisponibilidade</button>' : "";
    const close = delivery.canCloseUnavailable
      ? '<button type="button" class="button button-outline button-small" data-delivery-action="product-unavailable">Encerrar por indisponibilidade</button>' : "";
    if (propose || close) return propose + close;
    if (delivery.status === "awaiting_return_confirmation") {
      return '<button class="button button-dark button-small" data-delivery-action="confirm-return">Confirmar retorno recebido</button>';
    }
    return "";
  }
  if (role !== "courier" || delivery.collectionBlocked) return "";
  const simple = {
    available: ["accept", courierCanAccept ? "Aceitar entrega" : "Aceite indisponível"],
    heading_to_pickup: ["arrive-pickup", "Registrar chegada à coleta"],
    awaiting_pickup: ["collect", "Registrar coleta"],
    in_transit: ["arrive-destination", "Registrar chegada ao destino"],
    returning: ["report-return", "Registrar devolução à empresa"],
  }[delivery.status];
  let html = simple ? `<button class="button button-dark button-small" type="button" data-delivery-action="${simple[0]}" ${simple[0] === "accept" ? `data-available-id="${delivery.id}"` : ""} ${delivery.status === "available" && !courierCanAccept ? "disabled" : ""}>${simple[1]}</button>` : "";
  if (["heading_to_pickup", "awaiting_pickup", "in_transit", "awaiting_confirmation"].includes(delivery.status)) {
    html += '<input data-delivery-failure-reason aria-label="Motivo da falha" placeholder="Motivo da falha" maxlength="500" />'
      + '<button class="button button-outline button-small" data-delivery-action="fail">Registrar falha</button>';
  }
  if (delivery.status === "awaiting_confirmation") {
    html += '<input data-delivery-code inputmode="numeric" maxlength="6" aria-label="Código de confirmação" placeholder="Código de 6 dígitos" />'
      + '<button class="button button-dark button-small" data-delivery-action="confirm">Validar e finalizar</button>'
      + '<select data-delivery-occurrence aria-label="Ocorrência"><option value="recipient_absent">Destinatário ausente</option><option value="recipient_refused">Destinatário recusou</option></select>'
      + '<button class="button button-outline button-small" data-delivery-action="occurrences">Registrar ocorrência</button>';
  }
  return html;
}

export async function setupDeliveryPanel({ role, user, api, escapeHtml, showMessage,
  money = formatMoney }) {
  const panel = document.querySelector(`[data-delivery-panel="${role}"]`);
  if (!panel) return;
  if (role === "courier") panel.hidden = false;
  const list = panel.querySelector("[data-delivery-list]");
  const detail = panel.querySelector("[data-delivery-detail]");
  const card = panel.querySelector("[data-delivery-card]");
  const trackingRoot = panel.querySelector("[data-delivery-tracking]");
  const tracking = user && trackingRoot && mountDeliveryTracking({ role, user, api, root: trackingRoot });
  const message = panel.querySelector("[data-delivery-message]");
  const reload = panel.querySelector("[data-delivery-reload]");
  const courierFinancial = panel.querySelector("[data-courier-financial]");
  const courierHistory = panel.querySelector("[data-courier-history]");
  const availableMessage = panel.querySelector("[data-courier-available-message]");
  const currentEmpty = panel.querySelector("[data-courier-current-empty]");
  const currentSummary = panel.querySelector("[data-courier-current-summary]");
  const currentLink = panel.querySelector("[data-courier-current-link]");
  const completedMetric = panel.querySelector("[data-courier-completed]");
  const earningsMetric = panel.querySelector("[data-courier-earnings]");
  let accepting = false;
  let historicalDeliveries = [];
  let selectedHistoryId = null;
  let deliveries = [];
  let selected = null;
  let courierCanAccept = false;
  let currentDeliveryId = null;
  let selectionVersion = 0;
  let loadVersion = 0;
  let opening = false;
  const pendingOperations = new Set();
  const deliveryNotices = new Map();

  function syncNotice() {
    const notice = selected && deliveryNotices.get(selected.id);
    if (notice) showMessage(message, notice.text, notice.type);
    else { message.textContent = ""; message.hidden = true; }
  }

  function rememberNotice(deliveryId, text, type = "error") {
    deliveryNotices.set(deliveryId, { text, type });
    if (selected?.id === deliveryId) syncNotice();
  }

  function clearNotice(deliveryId) {
    deliveryNotices.delete(deliveryId);
    if (selected?.id === deliveryId) syncNotice();
  }

  function syncTracking(accepted = false) {
    if (!tracking) return;
    const eligible = selected && (role === "company" || !terminalStatuses.has(selected.status))
      && (role !== "courier" || selected.id === currentDeliveryId);
    tracking.select(eligible && !pendingOperations.has(selected.id) ? selected.id : null, { accepted });
  }

  const renderList = () => {
    if (role === "courier") {
      list.innerHTML = deliveries.length ? deliveries.map((delivery) => `
        <article class="dashboard-card available-card">
          <h3>Entrega #${delivery.id} · Pedido #${delivery.orderId}</h3>
          <p class="form-copy">${escapeHtml(delivery.company.name)}</p>
          ${delivery.pickupAddress && address(delivery.pickupAddress) ? `<p class="form-copy">Coleta: ${escapeHtml(address(delivery.pickupAddress))}</p>` : ""}
          ${actions(role, delivery, courierCanAccept && !accepting)}
        </article>`).join("") : '<p class="empty-copy">Nenhuma Entrega disponível no momento.</p>';
      return;
    }
    list.innerHTML = deliveries.length ? deliveries.map((delivery) => `
      <button class="catalog-company-button" type="button" data-delivery-id="${delivery.id}">
        <span>Entrega #${delivery.id} · Pedido #${delivery.orderId}</span>
        <small>${escapeHtml(deliveryStatusLabel(delivery.status, delivery.officialStatus))}</small>
      </button>`).join("") : '<p class="empty-copy">Nenhuma entrega para acompanhar.</p>';
  };
  function renderOperationalHistory() {
    if (!courierHistory) return;
    const selectedHistory = historicalDeliveries.find((item) => item.deliveryId === selectedHistoryId);
    courierHistory.innerHTML = `<h3>Histórico operacional</h3>${historicalDeliveries.length
      ? historicalDeliveries.map((item) => `<button class="catalog-company-button" type="button" data-history-id="${item.deliveryId}">
        Entrega #${item.deliveryId} · Pedido #${item.orderId}</button>`).join("")
      : '<p class="empty-copy">Nenhuma participação anterior.</p>'}
      ${selectedHistory ? operationalHistoryDetails(selectedHistory, money, escapeHtml) : ""}`;
  }
  courierHistory?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-history-id]");
    if (button) { selectedHistoryId = Number(button.dataset.historyId); renderOperationalHistory(); }
  });
  let disposeOperationalChat;
  const renderDetail = (accepted = false) => {
    disposeOperationalChat?.();
    if (card) card.hidden = !selected;
    if (currentEmpty) {
      currentEmpty.hidden = Boolean(selected);
      currentEmpty.textContent = "Nenhuma Entrega em andamento.";
      currentSummary.textContent = selected
        ? `Entrega #${selected.id} · ${deliveryStatusLabel(selected.status, selected.officialStatus)}`
        : "Nenhuma Entrega em andamento.";
      currentLink.hidden = !selected;
    }
    syncTracking(accepted);
    syncNotice();
    if (!selected) { detail.hidden = true; return; }
    detail.hidden = false;
    const events = selected.events || [];
    detail.innerHTML = `
      <h3>Entrega #${selected.id}</h3>
      <p class="catalog-status success"><strong>${escapeHtml(deliveryStatusLabel(selected.status, selected.officialStatus))}</strong></p>
      <p class="form-copy"><strong>Pedido:</strong> #${selected.orderId} · <strong>Empresa:</strong> ${escapeHtml(selected.company.name)}</p>
      ${selected.destination ? `<p class="form-copy"><strong>Destino:</strong> ${escapeHtml(address(selected.destination))}</p>` : ""}
      ${role === "courier" && selected.pickupAddress && address(selected.pickupAddress) ? `<p class="form-copy"><strong>Ponto de coleta / devolução:</strong> ${escapeHtml(address(selected.pickupAddress))}</p>` : ""}
      ${selected.recipient ? `<p class="form-copy"><strong>Destinatário:</strong> ${escapeHtml(selected.recipient.type === "self"
        ? `Próprio cliente: ${selected.recipient.name}` : `Outra pessoa: ${selected.recipient.name}`)}</p>` : ""}
      ${selected.client ? `<p class="form-copy"><strong>Cliente:</strong> ${escapeHtml(selected.client.fullName)}${selected.client.phone ? ` · ${escapeHtml(selected.client.phone)}` : ""}</p>` : ""}
      <p class="form-copy"><strong>Motoboy:</strong> ${escapeHtml(selected.courier?.fullName || "Ainda não atribuído")}</p>
      ${selected.courier ? `<p class="form-copy"><strong>Veículo:</strong> ${escapeHtml([vehicleLabel(selected.courier.vehicleType), selected.courier.vehicleIdentifier, selected.courier.plate].filter(Boolean).join(" · "))}</p>` : ""}
      ${selected.confirmationCode ? `<p class="confirmation-code"><strong>Código de confirmação:</strong> <code>${escapeHtml(selected.confirmationCode)}</code></p>` : ""}
      ${commercialDetails(role, selected.commercial, money, escapeHtml)}
      ${financialDetails(role, selected.financial, money, escapeHtml)}
      ${adjustmentDetails(role, selected, money, escapeHtml)}
      <div class="delivery-actions">${actions(role, selected, courierCanAccept)}</div>
      <div data-adjustment-editor></div>
      ${selected.status === "awaiting_revalidation" ? '<p class="form-copy">Retorno recebido. A empresa precisa verificar a viabilidade e autorizar a liberação.</p>' : ""}
      <h4>Histórico</h4>
      <ol class="delivery-events">${events.map((item) => `<li><strong>${escapeHtml(operationalEventLabel(item.eventType))}</strong><small>${escapeHtml(formatDateTime(item.occurredAt))}</small></li>`).join("")}</ol>`;
    if (["client","courier"].includes(role) && typeof document.createElement === "function") {
      const chatContainer=document.createElement("div"); detail.append(chatContainer);
      disposeOperationalChat=mountDeliveryChat(chatContainer,{api,role,deliveryId:selected.id,escapeHtml});
    }
    if (pendingOperations.has(selected.id)) {
      detail.querySelectorAll("[data-delivery-action]").forEach((button) => { button.disabled = true; });
    }
  };

  async function load() {
    const version = ++loadVersion;
    const selection = selectionVersion;
    if (role === "courier") {
      const [available, current, availability, earnings, operationalHistory] = await Promise.all([
        api("/api/courier/deliveries/available"), api("/api/courier/deliveries/current"),
        api("/api/courier/availability"),
        api("/api/courier/financial-entries").catch((error) => ({
          entries: [], totalReceivedCents: 0, unavailableMessage: error.message,
        })),
        api("/api/courier/deliveries/history").catch((error) => ({
          deliveries: [], unavailableMessage: error.message,
        })),
      ]);
      if (version !== loadVersion) return;
      historicalDeliveries = operationalHistory?.deliveries || [];
      if (completedMetric) completedMetric.textContent = operationalHistory?.unavailableMessage
        ? "Indisponível"
        : String(historicalDeliveries.filter(({ participationResult }) => participationResult === "completed").length);
      const financialEntries = Array.isArray(earnings?.entries) ? earnings.entries : [];
      if (earningsMetric) earningsMetric.textContent = earnings?.unavailableMessage ? "Indisponível"
        : financialEntries.length ? money(earnings.totalReceivedCents) : "Sem registros";
      if (courierHistory) {
        renderOperationalHistory();
        if (operationalHistory?.unavailableMessage) courierHistory.innerHTML +=
          `<p class="empty-copy">Histórico indisponível: ${escapeHtml(operationalHistory.unavailableMessage)}</p>`;
      }
      if (courierFinancial) {
        courierFinancial.innerHTML = `<h3>Remunerações registradas</h3>
          ${earnings?.unavailableMessage
    ? `<p class="empty-copy">Informações financeiras indisponíveis: ${escapeHtml(earnings.unavailableMessage)}</p>`
    : financialEntries.length ? `<p class="form-copy"><strong>Total:</strong> ${money(earnings.totalReceivedCents)}</p>
      <ul>${financialEntries.map((entry) => `<li>Entrega #${entry.deliveryId}: <strong>${money(entry.amountCents)}</strong><small>${escapeHtml(formatDateTime(entry.occurredAt))}</small></li>`).join("")}</ul>`
      : '<p class="empty-copy">Nenhuma remuneração registrada.</p>'}`;
      }
      selected = current.delivery;
      currentDeliveryId = selected?.id ?? null;
      courierCanAccept = availability.isOnline && current.delivery === null;
      deliveries = available.deliveries;
      renderList();
      renderDetail();
      return;
    } else {
      const result = await api(`/api/${role}/deliveries`);
      if (version !== loadVersion) return;
      deliveries = result.deliveries;
      if (selected && !opening && selection === selectionVersion) {
        selected = deliveries.find(({ id }) => id === selected.id) || null;
      }
    }
    renderList();
    if (opening || selection !== selectionVersion) return;
    // Drop geographic access as soon as the updated list confirms a terminal state.
    syncTracking();
    if (selected) await open(selected.id, { refresh: true });
    else renderDetail();
  }

  async function open(id, { refresh = false } = {}) {
    const version = ++selectionVersion;
    opening = true;
    if (!refresh) {
      selected = null;
      renderDetail();
    }
    try {
      const { delivery } = await api(`/api/${role}/deliveries/${id}`);
      if (version !== selectionVersion) return;
      selected = delivery;
      renderDetail();
    } catch (error) {
      if (version !== selectionVersion) return;
      if ([401, 403, 404].includes(error.status)) {
        selected = null;
        renderDetail();
      }
      throw error;
    } finally {
      if (version === selectionVersion) opening = false;
    }
  }

  list.addEventListener("click", async (event) => {
    if (role === "courier") {
      const button = event.target.closest("[data-available-id]");
      if (!button || accepting || !courierCanAccept) return;
      const id = Number(button.dataset.availableId);
      if (!deliveries.some((delivery) => delivery.id === id)) return;
      accepting = true;
      availableMessage.hidden = true;
      renderList();
      try {
        const { delivery } = await api(`/api/courier/deliveries/${id}/accept`, { method: "POST", body: "{}" });
        loadVersion++;
        deliveries = deliveries.filter((delivery) => delivery.id !== id);
        selected = delivery;
        currentDeliveryId = delivery.id;
        courierCanAccept = false;
        rememberNotice(id, `Entrega #${id} aceita.`, "success");
        renderDetail(true);
        document.dispatchEvent(new Event("ermes:courier-accepted"));
      } catch (error) {
        showMessage(availableMessage, error.message);
      } finally {
        accepting = false;
        await load().catch((error) => showMessage(availableMessage, error.message));
        renderList();
      }
      return;
    }
    const button = event.target.closest("[data-delivery-id]");
    if (button) {
      const deliveryId = Number(button.dataset.deliveryId);
      open(deliveryId).catch((error) => rememberNotice(deliveryId, error.message));
    }
  });
  async function openAdjustmentEditor(deliveryId) {
    const [{ orderVersion, currentItems, canPropose }, { products }] = await Promise.all([
      api(`/api/company/deliveries/${deliveryId}/adjustment`), api("/api/company/products"),
    ]);
    if (selected?.id !== deliveryId) return;
    if (!canPropose) throw new Error("A entrega não permite uma nova proposta.");
    const options = new Map(products.filter(({ isAvailable }) => isAvailable)
      .map(({ id, name }) => [id, { name, quantity: 0 }]));
    for (const { productId, name, quantity } of currentItems) options.set(productId, { name, quantity });
    detail.querySelector("[data-adjustment-editor]").innerHTML = `<form data-adjustment-form data-order-version="${orderVersion}">
      <h4>Montar proposta</h4>
      <p class="form-copy">Informe a quantidade final de cada produto. Use zero para remover ou omitir um item.</p>
      ${Array.from(options, ([id, item]) => `<label>${escapeHtml(item.name)}
        <input type="number" min="0" step="1" value="${item.quantity}" required data-adjustment-product="${id}">
      </label>`).join("")}
      <button class="button button-dark button-small">Enviar proposta</button></form>`;
  }

  detail.addEventListener("submit", async (event) => {
    const form = event.target.closest("[data-adjustment-form]");
    if (!form || role !== "company" || !selected) return;
    event.preventDefault();
    const deliveryId = selected.id;
    if (pendingOperations.has(deliveryId)) return;
    pendingOperations.add(deliveryId);
    clearNotice(deliveryId);
    syncTracking();
    const submit = form.querySelector("button");
    submit.disabled = true;
    try {
      const items = Array.from(form.querySelectorAll("[data-adjustment-product]"), (input) => ({
        productId: Number(input.dataset.adjustmentProduct), quantity: Number(input.value),
      })).filter(({ quantity }) => quantity !== 0);
      await api(`/api/company/deliveries/${deliveryId}/adjustment`, {
        method: "POST", body: JSON.stringify({ version: Number(form.dataset.orderVersion), items }),
      });
      await load();
      rememberNotice(deliveryId, `Entrega #${deliveryId}: proposta enviada ao cliente.`, "success");
    } catch (error) {
      rememberNotice(deliveryId, `Entrega #${deliveryId}: ${error.message}`);
    } finally {
      pendingOperations.delete(deliveryId);
      submit.disabled = false;
      if (selected?.id === deliveryId) syncTracking();
    }
  });

  detail.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-delivery-action]");
    if (!button || !selected) return;
    const deliveryId = selected.id;
    if (pendingOperations.has(deliveryId)) return;
    const action = button.dataset.deliveryAction;
    const prefixes = { client: "/api/client", company: "/api/company", courier: "/api/courier" };
    let body = {};
    if (action === "product-unavailable" && selected.orderVersion != null) {
      body = { version: selected.orderVersion };
    }
    if (action === "collect" && selected.pickupVersion != null) {
      body = { pickupVersion: selected.pickupVersion };
    }
    if (action === "confirm") body = { code: detail.querySelector("[data-delivery-code]").value };
    if (action === "fail") body = { reason: detail.querySelector("[data-delivery-failure-reason]").value };
    if (action === "occurrences") body = { type: detail.querySelector("[data-delivery-occurrence]").value };
    pendingOperations.add(deliveryId);
    clearNotice(deliveryId);
    button.disabled = true;
    syncTracking();
    try {
      if (action === "adjustment-edit") {
        await openAdjustmentEditor(deliveryId);
        return;
      }
      const endpoint = action.startsWith("adjustment-")
        ? `adjustment/${selected.adjustment.id}/${action.slice("adjustment-".length)}` : action;
      const result = await api(`${prefixes[role]}/deliveries/${deliveryId}/${endpoint}`, {
        method: "POST", body: JSON.stringify(body),
      });
      if (selected?.id === deliveryId) {
        selected = result.delivery ?? selected;
        renderDetail();
      }
      await load();
      rememberNotice(deliveryId, `Entrega #${deliveryId}: ${action === "confirm" ? "entrega finalizada." : "operação registrada."}`, "success");
    } catch (error) {
      await load().catch(() => {});
      rememberNotice(deliveryId, `Entrega #${deliveryId}: ${error.message}`);
    } finally {
      pendingOperations.delete(deliveryId);
      button.disabled = false;
      if (selected?.id === deliveryId) {
        if (action === "adjustment-edit") syncTracking();
        else renderDetail();
      }
    }
  });
  panel.querySelector("[data-courier-reload]")?.addEventListener("click", () => load().catch((error) => showMessage(availableMessage, error.message)));
  reload.addEventListener("click", () => load().catch((error) => showMessage(message, error.message)));
  document.addEventListener("ermes:delivery-changed", () => load().catch(() => {}));
  await load();
}
