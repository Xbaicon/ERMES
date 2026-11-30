import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const temporary = await mkdtemp(join(tmpdir(), "ermes-catalog-browser-"));
process.env.ERMES_DB_PATH = join(temporary, "test.sqlite");
process.env.NODE_ENV = "production";
const { db } = await import("../../src/database.js");
const { hashToken } = await import("../../src/security.js");
const { startServer } = await import("../../src/server.js");

let browser;
let server;
try {
  const token = "catalog-browser-test";
  const client = db.prepare(`INSERT INTO users (role, full_name, email, password_hash)
    VALUES ('client', 'Cliente do teste', 'catalogo@example.test', 'unused')`).run().lastInsertRowid;
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at)
    VALUES (?, ?, datetime('now', '+1 day'))`).run(hashToken(token), client);
  const insertCompany = db.prepare("INSERT INTO companies (name, cnpj, email) VALUES (?, ?, ?)");
  const insertProduct = db.prepare("INSERT INTO products (company_id, name, price_cents, unit_weight_kg) VALUES (?, ?, 500, 0.1)");
  for (const [label, cnpj] of [["A", "11111111000111"], ["B", "22222222000122"]]) {
    const company = insertCompany.run(`Mercado ${label}`, cnpj, `mercado-${label}@example.test`).lastInsertRowid;
    for (let index = 1; index <= 26; index++) {
      insertProduct.run(company, `Produto ${label} ${String(index).padStart(2, "0")}`);
    }
  }

  server = await startServer(0);
  const base = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || "/usr/bin/chromium" });
  for (const [width, height] of [[320, 740], [390, 844], [430, 932], [1366, 900]]) {
    const mobile = width < 900;
    const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
    try {
      await context.addCookies([{ name: "ermes_session", value: token, url: base, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(`${base}/pages/painel.html`);
      if (mobile) await page.locator("[data-dashboard-toggle]").click();
      await page.locator('[data-dashboard-menu] [data-dashboard-target="client-catalogo"]').click();

      await page.getByRole("button", { name: "Mercado A", exact: true }).click();
      const topSuccess = await addProduct(page, "Produto A 07", mobile, "top", "success");
      const repeat = await addProduct(page, "Produto A 07", mobile, "middle", "success");
      const bottomSuccess = await addProduct(page, "Produto A 09", mobile, "bottom", "success");
      assert.equal(await page.locator("[data-dashboard-cart-count]").textContent(), "3");

      await page.getByRole("button", { name: "Mercado B", exact: true }).click();
      const topError = await addProduct(page, "Produto B 07", mobile, "top", "error");
      const bottomError = await addProduct(page, "Produto B 09", mobile, "bottom", "error");
      assert.equal(await page.locator("[data-dashboard-cart-count]").textContent(), "3");
      assert.equal(await page.locator("[data-client-cart-subtotal]").textContent(), "R$ 15,00");
      assert.equal(await page.locator("[data-client-cart-weight]").textContent(), "0,3 kg");
      assert.equal(await page.locator(".catalog-product .success").count(), 0);
      if (mobile) assert.ok(topSuccess.lines > 1 && topError.lines > 1, `feedback multilinha em ${width}px`);
      console.log(`${width} × ${height}: feedback visível, ajuste superior de ${topSuccess.shift}/${topError.shift}px; centro e limite inferior sem ajuste (${repeat.shift}, ${bottomSuccess.shift}, ${bottomError.shift}px)`);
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

async function addProduct(page, product, mobile, position, type) {
  const card = page.locator(".catalog-product").filter({ has: page.getByRole("heading", { name: product, exact: true }) });
  const button = card.getByRole("button", { name: `Adicionar ${product} ao carrinho`, exact: true });
  const feedback = card.getByRole("status");
  await button.waitFor({ state: "visible" });
  await button.evaluate((element, { position, mobile }) => {
    const header = document.querySelector(".dashboard-sidebar").getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const targets = { top: (mobile ? header.bottom : 0) + 2, middle: innerHeight / 2, bottom: innerHeight - rect.height / 2 - 3 };
    window.scrollBy({ top: rect.top - targets[position], behavior: "instant" });
  }, { position, mobile });
  const before = await button.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const headerEnd = document.querySelector(".dashboard-sidebar").getBoundingClientRect().bottom;
    return { x, y, top: rect.top, headerEnd, viewportBottom: innerHeight, scrollY,
      isClickable: document.elementFromPoint(x, y) === element };
  });
  assert.ok(before.isClickable, `${product} recebe o acionamento em ${position}`);
  if (position === "top") assert.ok(Math.abs(before.top - (mobile ? before.headerEnd : 0) - 2) <= 1);
  if (position === "bottom") assert.ok(Math.abs(before.y - before.viewportBottom + 3) <= 1);
  if (mobile) await page.touchscreen.tap(before.x, before.y);
  else await page.mouse.click(before.x, before.y);

  const expected = type === "success" ? /Produto adicionado ao carrinho/ : /Esvazie o carrinho/;
  await feedback.filter({ hasText: expected }).waitFor({ state: "visible" });
  assert.equal(await feedback.getAttribute("aria-atomic"), "true");
  assert.match(await feedback.getAttribute("class"), new RegExp(`\\b${type}\\b`));
  const geometry = await feedback.evaluate((element, mobile) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const lines = [...range.getClientRects()];
    const top = mobile ? document.querySelector(".dashboard-sidebar").getBoundingClientRect().bottom : 0;
    const fullyVisible = lines.length > 0 && lines.every((line) => line.top >= top && line.bottom <= innerHeight
      && document.elementFromPoint(line.left + line.width / 2, line.top + line.height / 2) === element);
    return { fullyVisible, scrollY, lines: lines.length };
  }, mobile);
  assert.ok(geometry.fullyVisible, `${product} tem feedback efetivamente visível em ${position}`);
  assert.ok(await button.evaluate((element) => document.activeElement === element), "o botão mantém o foco");
  assert.ok(await page.locator('[data-dashboard-section="client-catalogo"]').isVisible());
  const shift = before.scrollY - geometry.scrollY;
  if (position === "top") assert.ok(shift > 0 && shift < 100, "o ajuste próximo ao topo é pequeno");
  else assert.equal(shift, 0, "feedback já visível não deve mudar a rolagem");
  return { shift, lines: geometry.lines };
}
