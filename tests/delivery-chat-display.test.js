import test from "node:test";
import assert from "node:assert/strict";
import { renderDeliveryChatMessages } from "../public/js/delivery-chat.js";

const escapeHtml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");

test("chat da Entrega exibe autor autorizado, lado e horário de Brasília sem HTML fornecido", () => {
  const messages = [
    { id: 1, senderRole: "client", senderName: "Cliente <teste>", message: "Oi <script>", sentAt: "2026-12-03 00:46:00" },
    { id: 2, senderRole: "courier", senderName: "Motoboy demonstrativo", message: "Estou no local.", sentAt: "2026-12-03 00:47:00" },
  ];
  const clientView = renderDeliveryChatMessages(messages, "client", escapeHtml);
  assert.match(clientView, /chat-message own.*Cliente &lt;teste&gt;/s);
  assert.match(clientView, /chat-message".*Motoboy demonstrativo/s);
  assert.match(clientView, /02\/12\/2026 às 21:46:00/);
  assert.match(clientView, /02\/12\/2026 às 21:47:00/);
  assert.doesNotMatch(clientView, /<script>|Atribuição #/);
  const courierView = renderDeliveryChatMessages(messages, "courier", escapeHtml);
  assert.match(courierView, /chat-message own.*Motoboy demonstrativo/s);
});
