import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const temporary = await mkdtemp(join(tmpdir(), "ermes-mel019-browser-"));
process.env.ERMES_DB_PATH = join(temporary, "test.sqlite");
process.env.NODE_ENV = "production";
const { db, seedDevelopmentData } = await import("../../src/database.js");
const { hashToken } = await import("../../src/security.js");
const { startServer } = await import("../../src/server.js");

let browser;
let server;
try {
  seedDevelopmentData();
  const company = db.prepare("SELECT id FROM users WHERE role = 'company'").get().id;
  const client = Number(db.prepare(`INSERT INTO users (role, full_name, email, password_hash)
    VALUES ('client', 'Cliente fictício', 'mel019@example.test', 'unused')`).run().lastInsertRowid);
  const insertSession = db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at)
    VALUES (?, ?, datetime('now', '+1 day'))`);
  insertSession.run(hashToken("mel019-company"), company);
  insertSession.run(hashToken("mel019-client"), client);
  const productIds = db.prepare("SELECT id FROM products ORDER BY id").all().map(({ id }) => id);
  db.prepare("UPDATE products SET is_available = 0 WHERE id = ?").run(productIds[0]);
  db.prepare("UPDATE products SET is_available = 0 WHERE id = ?").run(productIds[1]);
  db.prepare("UPDATE products SET archived_at = CURRENT_TIMESTAMP WHERE id = ?").run(productIds[1]);

  server = await startServer(0);
  const base = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || "/usr/bin/chromium" });
  for (const viewport of [{ width: 1366, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, isMobile: viewport.width < 900, hasTouch: viewport.width < 900 });
    try {
      const errors = [];
      await context.addCookies([{ name: "ermes_session", value: "mel019-company", url: base, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${base}/pages/painel.html`);
      await page.locator("[data-product-form]").waitFor({ state: "attached" });
      if (viewport.width < 900) await page.locator("[data-dashboard-toggle]").click();
      await page.locator('[data-dashboard-menu] [data-dashboard-target="company-catalogo"]').click();
      await page.locator(`[data-product-row="${productIds[0]}"]`).waitFor();
      await page.screenshot({ path: `/tmp/ermes-mel019-${viewport.width}-products.png` });
      assert.equal(await page.locator(`[data-product-row="${productIds[1]}"]`).count(), 0);
      assert.match(await page.locator(`[data-product-row="${productIds[0]}"]`).innerText(), /Indisponível/);
      await page.locator(`[data-product-edit="${productIds[0]}"]`).click();
      assert.equal(await page.locator("[data-product-form-title]").innerText(), "Alterar produto");
      assert.equal(await page.locator("#product-price").inputValue(), "19,90");
      await page.locator("#product-price").fill("45,90");
      await page.locator("[data-product-submit]").click();
      await page.getByText("Produto alterado.").waitFor();
      assert.equal(db.prepare("SELECT price_cents FROM products WHERE id = ?").get(productIds[0]).price_cents, 4590);
      assert.equal(db.prepare("SELECT count(*) AS count FROM products").get().count, 2);
      assert.equal(await page.locator("[data-product-form-title]").innerText(), "Novo produto");
      await page.locator(`[data-product-edit="${productIds[0]}"]`).click();
      await page.locator("#product-name").fill("Nome ainda não salvo");
      page.once("dialog", (dialog) => dialog.dismiss());
      await page.locator("[data-product-cancel-edit]").click();
      assert.equal(await page.locator("[data-product-form-title]").innerText(), "Alterar produto");
      assert.equal(await page.locator("#product-name").inputValue(), "Nome ainda não salvo");
      page.once("dialog", (dialog) => dialog.accept());
      await page.locator("[data-product-cancel-edit]").click();
      assert.equal(await page.locator("[data-product-form-title]").innerText(), "Novo produto");
      await page.locator("#product-name").fill(`Produto teste ${viewport.width}`);
      await page.locator("#product-price").fill("0,01");
      await page.locator("#product-weight").fill("0.5");
      await page.locator("[data-product-submit]").click();
      await page.getByText("Produto cadastrado.").waitFor();
      assert.equal(db.prepare("SELECT price_cents FROM products WHERE name = ?").get(`Produto teste ${viewport.width}`).price_cents, 1);
      page.once("dialog", (dialog) => dialog.accept());
      await page.locator(`[data-product-archive="${productIds[0]}"]`).click();
      await page.locator(`[data-product-row="${productIds[0]}"]`).waitFor({ state: "detached" });
      assert.ok(db.prepare("SELECT archived_at FROM products WHERE id = ?").get(productIds[0]).archived_at);
      assert.deepEqual(errors, []);
      if (viewport.width < 900) await page.locator("[data-dashboard-toggle]").click();
      await page.locator('[data-dashboard-menu] [data-dashboard-target="company-frete"]').click();
      await page.screenshot({ path: `/tmp/ermes-mel019-${viewport.width}-freight.png`, fullPage: true });
      assert.equal(await page.locator("[data-company-freight-address] input").evaluateAll(
        (inputs) => inputs.every((input) => input.getBoundingClientRect().right <= innerWidth)), true);

      await context.clearCookies();
      await context.addCookies([{ name: "ermes_session", value: "mel019-client", url: base, httpOnly: true }]);
      await context.addInitScript(() => {
        navigator.geolocation.getCurrentPosition = (success) => success({ coords: { latitude: -12.97, longitude: -38.5 } });
      });
      const clientPage = await context.newPage();
      clientPage.on("pageerror", (error) => errors.push(error.message));
      let deferLocation = false;
      let releaseLocation;
      await clientPage.route("**/api/client/location-address", async (route) => {
        if (deferLocation) await new Promise((resolve) => { releaseLocation = resolve; });
        await route.fulfill({ json: { address: {
        postalCode: "40000000", state: "BA", city: "Salvador", neighborhood: "Centro",
        street: "Rua Teste", number: "10", complement: "",
        } } });
      });
      await clientPage.goto(`${base}/pages/painel.html`);
      clientPage.setDefaultTimeout(5000);
      if (viewport.width < 900) await clientPage.locator("[data-dashboard-toggle]").click();
      await clientPage.locator('[data-dashboard-menu] [data-dashboard-target="client-carrinho"]').click();
      assert.equal(await clientPage.locator("[data-client-destination-type]").count(), 3);
      await clientPage.locator('[data-client-destination-type][value="current"]').check();
      await clientPage.screenshot({ path: `/tmp/ermes-mel019-${viewport.width}-cart.png` });
      assert.equal(await clientPage.locator("[data-client-manual-address]").isVisible(), false);
      await clientPage.locator("[data-use-client-location]").click();
      await clientPage.getByText("Confira e complete o endereço.").waitFor();
      assert.equal(await clientPage.locator("[data-client-manual-address]").isVisible(), true);
      assert.equal(await clientPage.locator("#order-street").inputValue(), "Rua Teste");
      await clientPage.locator('[data-client-destination-type][value="manual"]').check();
      assert.equal(await clientPage.locator("#order-street").inputValue(), "");
      await clientPage.locator("#order-street").fill("Rua Manual");
      await clientPage.locator('[data-client-destination-type][value="default"]').check();
      await clientPage.locator('[data-client-destination-type][value="manual"]').check();
      assert.equal(await clientPage.locator("#order-street").inputValue(), "Rua Manual");
      deferLocation = true;
      await clientPage.locator('[data-client-destination-type][value="current"]').check();
      const locationRequest = clientPage.waitForRequest("**/api/client/location-address");
      await clientPage.locator("[data-use-client-location]").click();
      await locationRequest;
      await clientPage.locator('[data-client-destination-type][value="manual"]').check();
      const locationResponse = clientPage.waitForResponse("**/api/client/location-address");
      releaseLocation();
      await locationResponse;
      assert.equal(await clientPage.locator("#order-street").inputValue(), "Rua Manual");
      assert.equal(await clientPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (viewport.width < 900) await clientPage.locator("[data-dashboard-toggle]").click();
      await clientPage.locator('[data-dashboard-menu] [data-dashboard-target="client-pedidos"]').click();
      await clientPage.locator("[data-client-draft-detail]").evaluate((detail) => { detail.hidden = false; });
      await clientPage.locator(".draft-destination").evaluate((details) => { details.open = true; });
      await clientPage.screenshot({ path: `/tmp/ermes-mel019-${viewport.width}-draft.png`, fullPage: true });
      assert.equal(await clientPage.locator("[data-draft-destination-form] input").evaluateAll(
        (inputs) => inputs.every((input) => input.getBoundingClientRect().right <= innerWidth)), true);
      await clientPage.evaluate(async () => {
        const { mountDeliveryChat } = await import("/js/delivery-chat.js");
        const host = document.createElement("section");
        document.querySelector("[data-client-draft-detail]").append(host);
        window.disposeMel019Chat = mountDeliveryChat(host, {
          role: "client", deliveryId: 1,
          escapeHtml: (value) => {
            const span = document.createElement("span");
            span.textContent = String(value || "");
            return span.innerHTML;
          },
          api: async () => ({ chat: { readOnly: false, assignmentId: 1, messages: [
            { id: 1, senderName: "Cliente fictício", senderRole: "client", message: "Estou aguardando.", sentAt: "2026-12-02 14:00:00" },
            { id: 2, senderName: "Motoboy fictício", senderRole: "courier", message: "Estou no local.", sentAt: "2026-12-02 14:01:00" },
          ] } }),
        });
      });
      await clientPage.locator(".operational-chat .chat-message").first().waitFor();
      assert.equal(await clientPage.locator(".operational-chat .chat-message.own").count(), 1);
      await clientPage.screenshot({ path: `/tmp/ermes-mel019-${viewport.width}-chat.png`, fullPage: true });
      await clientPage.evaluate(() => window.disposeMel019Chat());
      assert.deepEqual(errors, []);
      console.log(`${viewport.width}px: produtos, preço, arquivo e três destinos verificados no navegador`);
      db.prepare("DELETE FROM products WHERE name = ?").run(`Produto teste ${viewport.width}`);
      db.prepare("UPDATE products SET archived_at = NULL, is_available = 0, price_cents = 1990 WHERE id = ?").run(productIds[0]);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(temporary, { recursive: true, force: true });
}
