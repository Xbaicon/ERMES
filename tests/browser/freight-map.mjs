import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const temporary = await mkdtemp(join(tmpdir(), "ermes-freight-browser-"));
process.env.ERMES_DB_PATH = join(temporary, "test.sqlite");
process.env.NODE_ENV = "production";
const { db } = await import("../../src/database.js");
const { startServer } = await import("../../src/server.js");

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
let browser;
let server;
try {
  server = await startServer(0);
  const origin = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || "/usr/bin/chromium" });
  for (const viewport of [{ width: 390, height: 844 }, { width: 1366, height: 900 }]) {
    const page = await browser.newPage({ viewport, isMobile: viewport.width < 900, hasTouch: viewport.width < 900 });
    let tileMode = "blocked";
    let observedReferer;
    let allowResponse;
    const firstMapResponses = new Promise((resolve) => { allowResponse = resolve; });
    await page.route("https://tile.openstreetmap.org/**", async (route) => {
      observedReferer = (await route.request().allHeaders()).referer;
      await firstMapResponses;
      await route.fulfill({ status: tileMode === "blocked" ? 403 : 200,
        headers: { "access-control-allow-origin": "*", "content-type": "image/png" }, body: pixel });
    });
    let companies = [];
    await page.route("**/api/public/freight/companies", (route) => route.fulfill({
      json: { available: true, companies },
    }));
    await page.goto(origin);
    await page.locator("[data-sim-result]").filter({ hasText: "Nenhuma empresa" }).waitFor({ state: "attached" });
    assert.equal(await page.locator("#sim-company").isDisabled(), true);
    companies = [{ id: 1, name: "Empresa fictícia" }];
    await page.reload();
    await page.locator("#sim-company option").filter({ hasText: "Empresa fictícia" }).waitFor({ state: "attached" });
    assert.equal(await page.locator("#sim-company").isDisabled(), false);
    await page.evaluate(async () => {
      const originalMap = window.L.map;
      const originalMarker = window.L.marker;
      window.L.map = (...args) => (window.testMap = originalMap(...args));
      window.L.marker = (...args) => (window.testMarker = originalMarker(...args));
      const { createLocationChooser } = await import("/js/freight-location.js");
      const host = document.createElement("main");
      document.body.replaceChildren(host);
      const choice = (token, kind) => ({ kind, token, eligible: kind === "precise", latitude: -23.55,
        longitude: -46.63, interpreted: { street: "Rua Fictícia das Entregas" },
        mismatch: kind === "approximate" ? ["número"] : [] });
      window.confirmedLocation = null;
      window.confirmationCount = 0;
      window.holdReverse = false;
      window.reverseResponses = [];
      const chooser = createLocationChooser(host, {
        requestPath: "/test",
        api: async (_path, { body }) => {
          const { selection } = JSON.parse(body);
          if (!selection) return { locations: [choice("precise", "precise"), choice("approximate", "approximate")] };
          window.adjustedLocation = selection;
          if (window.holdReverse) return new Promise((resolve, reject) => window.reverseResponses.push({ resolve, reject }));
          return { token: "reverse-verified" };
        },
        onConfirm: async (token) => { window.confirmedLocation = token; window.confirmationCount++; },
      });
      window.testChooser = chooser;
      await chooser.load();
    });
    const precise = page.getByRole("button", { name: "Confirmar esta localização" });
    const adjusted = page.getByRole("button", { name: "Confirmar ponto ajustado" });
    const maps = page.getByRole("button", { name: "Ver no mapa" });
    await maps.first().click();
    assert.equal(await precise.isDisabled(), true);
    allowResponse();
    await page.getByRole("status").filter({ hasText: "Mapa-base indisponível" }).waitFor();
    assert.equal(await precise.isDisabled(), true);
    assert.equal(await page.evaluate(() => window.confirmedLocation), null);
    assert.equal(observedReferer, `${origin}/`);

    tileMode = "available";
    await maps.first().click();
    await page.locator("button:not([disabled])").filter({ hasText: "Confirmar esta localização" }).waitFor();
    await maps.last().click();
    await page.locator("button:not([disabled])").filter({ hasText: "Confirmar ponto ajustado" }).waitFor();
    assert.equal(await precise.isDisabled(), true);
    const marker = page.locator(".leaflet-marker-draggable");
    await marker.scrollIntoViewIfNeeded();
    const bounds = await marker.boundingBox();
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y + 15, { steps: 7 });
    await page.mouse.up();
    await adjusted.click();
    await page.getByRole("status").filter({ hasText: "Localização confirmada." }).waitFor();
    const { selected, confirmed } = await page.evaluate(() => ({
      selected: window.adjustedLocation, confirmed: window.confirmedLocation,
    }));
    assert.equal(confirmed, "reverse-verified");
    assert.equal(selected.confirmed, true);
    assert.notEqual(selected.latitude, -23.55);
    assert.notEqual(selected.longitude, -46.63);
    async function openPending() {
      await page.evaluate(async () => {
        window.holdReverse = true;
        window.reverseResponses = [];
        await window.testChooser.load();
      });
      await maps.last().click();
      await page.locator("button:not([disabled])").filter({ hasText: "Confirmar ponto ajustado" }).waitFor();
      await adjusted.click();
      await page.waitForFunction(() => window.reverseResponses.length === 1);
    }
    const confirmationsBefore = await page.evaluate(() => window.confirmationCount);
    await openPending();
    tileMode = "blocked";
    await page.evaluate(() => window.testMap.setView([-23.65, -46.73], 18, { animate: false }));
    await page.getByRole("status").filter({ hasText: "Mapa-base indisponível" }).waitFor();
    assert.equal(await page.evaluate(() => window.testMap.getBounds().contains(window.testMarker.getLatLng())), false);
    await page.evaluate(() => window.reverseResponses[0].resolve({ token: "obsolete-map" }));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await page.evaluate(() => window.confirmationCount), confirmationsBefore);
    assert.equal(await adjusted.isDisabled(), true);

    tileMode = "available";
    await maps.last().click();
    await page.locator("button:not([disabled])").filter({ hasText: "Confirmar ponto ajustado" }).waitFor();
    assert.equal(await page.evaluate(() => window.confirmationCount), confirmationsBefore);
    await adjusted.click();
    await page.waitForFunction(() => window.reverseResponses.length === 2);
    await page.evaluate(() => window.reverseResponses[1].resolve({ token: "recovered-map" }));
    await page.getByRole("status").filter({ hasText: "Localização confirmada." }).waitFor();
    assert.equal(await page.evaluate(() => window.confirmedLocation), "recovered-map");

    await openPending();
    await page.evaluate(() => window.testMarker.setLatLng([-23.5499, -46.63]));
    await page.locator("button:not([disabled])").filter({ hasText: "Confirmar ponto ajustado" }).waitFor();
    await adjusted.click();
    await page.waitForFunction(() => window.reverseResponses.length === 2);
    await page.evaluate(() => window.reverseResponses[0].reject(new Error("erro da tentativa antiga")));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await adjusted.isDisabled(), true);
    assert.equal(await page.getByRole("status").textContent(), "Validando a localização…");
    assert.equal(await page.evaluate(() => window.confirmationCount), confirmationsBefore + 1);
    await page.evaluate(() => window.reverseResponses[1].resolve({ token: "new-point" }));
    await page.getByRole("status").filter({ hasText: "Localização confirmada." }).waitFor();
    assert.equal(await page.evaluate(() => window.adjustedLocation.latitude), -23.5499);

    await openPending();
    await maps.first().click();
    await page.locator("button:not([disabled])").filter({ hasText: "Confirmar esta localização" }).waitFor();
    await page.evaluate(() => window.reverseResponses[0].resolve({ token: "obsolete-candidate" }));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await page.evaluate(() => window.confirmationCount), confirmationsBefore + 2);
    assert.equal(await precise.isDisabled(), false);
    assert.equal(await adjusted.isDisabled(), true);
    await precise.click();
    await page.getByRole("status").filter({ hasText: "Localização confirmada." }).waitFor();
    assert.equal(await page.evaluate(() => window.confirmedLocation), "precise");

    await openPending();
    await page.evaluate(() => window.testChooser.load());
    await page.evaluate(() => window.reverseResponses[0].resolve({ token: "obsolete-generation" }));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await page.evaluate(() => window.confirmationCount), confirmationsBefore + 3);
    assert.equal(await adjusted.isDisabled(), true);
    console.log(`${viewport.width} × ${viewport.height}: mapa bloqueado, resposta atrasada, marcador, candidato, geração e nova confirmação passaram.`);
    await page.close();
  }
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(temporary, { recursive: true, force: true });
}
