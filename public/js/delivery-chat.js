import { formatDateTime } from "./presentation.js";

export function renderDeliveryChatMessages(messages, role, escapeHtml) {
  if (!messages.length) return '<p class="empty-copy">Nenhuma mensagem nesta Entrega.</p>';
  return `<ol class="chat-message-list">${messages.map((item) => `
    <li class="chat-message${item.senderRole === role ? " own" : ""}" data-chat-message-id="${item.id}">
      <strong>${escapeHtml(item.senderName)}</strong>
      <p>${escapeHtml(item.message)}</p>
      <time>${escapeHtml(formatDateTime(item.sentAt))}</time>
    </li>`).join("")}</ol>`;
}

export function mountDeliveryChat(container, { api, role, deliveryId, escapeHtml }) {
  let disposed = false;
  let chat;
  let timer;
  container.classList.add("operational-chat");
  container.innerHTML = `<h4>Conversa da Entrega</h4>
    <div class="chat-history" data-messages aria-live="polite"></div>
    <form class="chat-form"><label>Mensagem<textarea name="message" rows="2" maxlength="2000"
      placeholder="Digite sua mensagem…" required></textarea></label>
      <div class="form-actions"><button class="button button-outline" type="button" data-preset>Estou no local.</button>
        <button class="button button-dark" type="submit">Enviar</button></div></form>
    <p class="catalog-status" role="status"></p>`;
  const form = container.querySelector("form");
  const status = container.querySelector('[role="status"]');
  const history = container.querySelector("[data-messages]");
  const send = form.querySelector('button[type="submit"]');
  const path = `/api/${role}/deliveries/${deliveryId}/chat`;
  const render = (result) => {
    if (disposed) return;
    chat = result.chat;
    history.innerHTML = renderDeliveryChatMessages(chat.messages, role, escapeHtml);
    form.hidden = chat.readOnly;
    status.textContent = "";
  };
  async function poll() {
    try { render(await api(path)); }
    catch (error) {
      if (!disposed) {
        history.replaceChildren();
        form.hidden = true;
        status.textContent = error.message;
      }
    } finally { if (!disposed) timer = setTimeout(poll, 5000); }
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!chat || chat.readOnly || send.disabled) return;
    send.disabled = true;
    try {
      render(await api(path, { method: "POST", body: JSON.stringify({
        message: form.elements.message.value, assignmentId: chat.assignmentId,
      }) }));
      if (!disposed) form.reset();
    } catch (error) { if (!disposed) status.textContent = error.message; }
    finally { send.disabled = false; }
  });
  container.querySelector("[data-preset]").addEventListener("click", () => {
    form.elements.message.value = "Estou no local.";
    form.elements.message.focus();
  });
  const dispose = () => {
    disposed = true;
    clearTimeout(timer);
    container.replaceChildren();
    document.removeEventListener("ermes:logout", dispose);
  };
  document.addEventListener("ermes:logout", dispose);
  poll();
  return dispose;
}
