import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { constants, runInNewContext } from "node:vm";
import { createSessionEvents } from "../public/js/session-events.js";

const scriptPath = fileURLToPath(new URL("../public/js/script.js", import.meta.url));
const script = await readFile(scriptPath, "utf8");
const guestHeader = '<a href="pages/login.html">Entrar</a>';
const authenticatedUser = { fullName: "Ana Silva" };
const logoutGraceMs = 5_000;
const settleSession = () => new Promise((resolve) => setImmediate(resolve));

async function openHome() {
  const header = { innerHTML: guestHeader };
  const mobile = { href: "pages/login.html", textContent: "Entrar", setAttribute(name, value) { this[name] = value; } };
  const elements = { "[data-auth-actions]": header, "[data-mobile-auth-action]": mobile };
  const browser = new EventTarget();
  const document = {
    body: { dataset: { page: "home" } },
    hidden: false,
    querySelector: (selector) => elements[selector],
    querySelectorAll: () => [],
    createElement: () => ({ get innerHTML() { return this.textContent; } }),
  };
  let time = 0;
  let timerId = 0;
  const timers = new Map();
  browser.setTimeout = (callback, delay) => {
    const id = ++timerId;
    timers.set(id, { at: time + delay, callback });
    return id;
  };
  browser.clearTimeout = (id) => timers.delete(id);
  const clock = {
    advance(milliseconds) {
      time += milliseconds;
      for (const [id, { at, callback }] of [...timers]) {
        if (at <= time && timers.delete(id)) callback();
      }
    },
    get pending() { return timers.size; },
  };
  const requests = [];
  const channels = [];
  browser.BroadcastChannel = class extends EventTarget {
    constructor() {
      super();
      channels.push(this);
    }
    close() { this.closed = true; }
  };
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const sendStorageEvent = (key, value) => browser.dispatchEvent(Object.assign(new Event("storage"), { key, newValue: value }));
  const items = new Map();
  const otherTab = createSessionEvents({ browser: Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (key) => items.get(key),
      setItem(key, value) {
        items.set(key, value);
        sendStorageEvent(key, value);
      },
    },
  }) });
  browser.localStorage = { getItem: (key) => items.get(key) };
  runInNewContext(script, {
    document,
    performance: { now: () => time },
    window: browser,
    fetch: (path, options) => new Promise((resolve, reject) => {
      assert.equal(path, "/api/auth/me");
      assert.equal(options.credentials, "same-origin");
      assert.equal(options.cache, "no-store");
      const respond = (user, ok = true) => resolve({ ok, json: async () => ({ user }) });
      respond.waitForBody = (body) => resolve({ ok: true, json: () => body });
      respond.fail = reject;
      requests.push(respond);
      markStarted();
    }),
  }, {
    filename: scriptPath,
    importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  await started;
  return { header, mobile, browser, document, clock, requests, otherTab, items, sendStorageEvent, channels };
}

function assertNavigation(home, authenticated) {
  const label = authenticated ? "Meu painel" : "Entrar";
  const destination = authenticated ? "pages/painel.html" : "pages/login.html";
  assert.ok(home.header.innerHTML.includes(`href="${destination}">${label}</a>`));
  assert.ok(!home.header.innerHTML.includes(authenticated ? "pages/login.html" : "pages/painel.html"));
  assert.equal(home.mobile.textContent, label);
  assert.equal(home.mobile.href, destination);
}

test("a mesma sessão da página inicial controla o cabeçalho e o menu móvel", async () => {
  for (const user of [null, authenticatedUser]) {
    const home = await openHome();
    assert.equal(home.requests.length, 1);
    home.requests[0](user);
    await settleSession();
    assertNavigation(home, Boolean(user));
  }
});

test("a página inicial retorna à navegação de visitante ao perder a sessão", async () => {
  for (const event of [new Event("focus"), Object.assign(new Event("pageshow"), { persisted: true })]) {
    const home = await openHome();
    home.requests[0](authenticatedUser);
    await settleSession();
    assertNavigation(home, true);

    home.browser.dispatchEvent(event);
    home.requests[1](null, event.type === "pageshow");
    await settleSession();
    assertNavigation(home, false);
  }
});

test("uma resposta de sessão antiga não restaura o acesso após uma consulta mais recente", async () => {
  const home = await openHome();
  home.browser.dispatchEvent(new Event("focus"));
  home.requests[1](null);
  await settleSession();
  home.requests[0](authenticatedUser);
  await settleSession();
  assertNavigation(home, false);
});

test("logout em outra aba descarta respostas antigas e revalida uma vez após a conclusão", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);

  home.browser.dispatchEvent(new Event("focus"));
  const { promise: body, resolve: finishBody } = Promise.withResolvers();
  home.requests[1].waitForBody(body);
  home.browser.dispatchEvent(new Event("focus"));
  await settleSession();

  home.otherTab.announce("logout-start");
  const [[key, logoutNotice]] = home.items;
  assertNavigation(home, false);
  home.browser.dispatchEvent(new Event("focus"));
  assert.equal(home.requests.length, 3);
  assert.equal(home.clock.pending, 1);

  home.otherTab.announce("logout-complete");
  home.sendStorageEvent(key, logoutNotice);
  home.sendStorageEvent(key, home.items.get(key));
  assert.equal(home.requests.length, 4);
  home.requests[3](null);
  await settleSession();

  finishBody({ user: authenticatedUser });
  home.requests[2](authenticatedUser);
  await settleSession();
  assertNavigation(home, false);
  assert.equal(home.clock.pending, 0);
  home.clock.advance(logoutGraceMs);
  assert.equal(home.requests.length, 4);
});

test("falha na revalidação mantém o visitante e um novo login legítimo atualiza a página", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);

  home.otherTab.announce("logout-start");
  home.otherTab.announce("logout-complete");
  home.requests[1].fail(new Error("Rede indisponível"));
  await settleSession();
  assertNavigation(home, false);

  home.otherTab.announce();
  home.requests[2](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);
  assert.equal(home.requests.length, 3);
});

test("restauração pelo histórico reabre o canal e revalida uma vez com o aviso mais recente", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);

  home.browser.dispatchEvent(new Event("pagehide"));
  assert.equal(home.channels[0].closed, true);
  const notice = "logout-complete:1:0.5";
  home.items.set("ermes:session-change", notice);
  home.browser.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  assert.equal(home.channels.length, 2);
  assertNavigation(home, false);

  home.channels[1].dispatchEvent(new MessageEvent("message", { data: notice }));
  assert.equal(home.requests.length, 2);
  home.requests[1](null);
  await settleSession();
  assertNavigation(home, false);
});

test("sem aviso final, o prazo libera uma consulta e mantém a resposta anterior invalidada", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);
  home.browser.dispatchEvent(new Event("focus"));

  home.otherTab.announce("logout-start");
  assertNavigation(home, false);
  home.clock.advance(logoutGraceMs - 1);
  home.browser.dispatchEvent(new Event("focus"));
  assert.equal(home.requests.length, 2);
  assert.equal(home.clock.pending, 1);

  home.clock.advance(1);
  assert.equal(home.requests.length, 3);
  assertNavigation(home, false);
  home.requests[1](authenticatedUser);
  await settleSession();
  assertNavigation(home, false);
  home.requests[2](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);
  assert.equal(home.clock.pending, 0);
  home.clock.advance(logoutGraceMs * 2);
  assert.equal(home.requests.length, 3);
});

test("se o servidor revogou a sessão sem aviso final, o foco após o prazo mantém Entrar", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  home.document.hidden = true;
  home.otherTab.announce("logout-start");
  home.clock.advance(logoutGraceMs);
  assert.equal(home.clock.pending, 0);
  assert.equal(home.requests.length, 1);

  home.document.hidden = false;
  home.browser.dispatchEvent(new Event("focus"));
  assert.equal(home.requests.length, 2);
  home.requests[1](null);
  await settleSession();
  assertNavigation(home, false);
});

test("aviso final tardio invalida uma consulta de recuperação em trânsito", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  home.otherTab.announce("logout-start");
  home.clock.advance(logoutGraceMs);
  assert.equal(home.requests.length, 2);

  home.otherTab.announce("logout-complete");
  assert.equal(home.requests.length, 3);
  home.requests[2](null);
  await settleSession();
  home.requests[1](authenticatedUser);
  await settleSession();
  assertNavigation(home, false);
  assert.equal(home.clock.pending, 0);
});

test("ao voltar pelo histórico, o prazo vencido libera a consulta sem deixar timer ativo", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  home.otherTab.announce("logout-start");
  assert.equal(home.clock.pending, 1);
  home.browser.dispatchEvent(new Event("pagehide"));
  assert.equal(home.clock.pending, 0);
  home.clock.advance(logoutGraceMs);
  assert.equal(home.requests.length, 1);

  home.browser.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  assert.equal(home.requests.length, 2);
  home.requests[1](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);
  assert.equal(home.clock.pending, 0);
});

test("uma falha de rede durante a recuperação não inicia novas consultas sozinha", async () => {
  const home = await openHome();
  home.requests[0](authenticatedUser);
  await settleSession();
  home.otherTab.announce("logout-start");
  home.clock.advance(logoutGraceMs);
  home.requests[1].fail(new Error("Rede indisponível"));
  await settleSession();
  assertNavigation(home, false);

  home.clock.advance(logoutGraceMs * 2);
  assert.equal(home.requests.length, 2);
  assert.equal(home.clock.pending, 0);
  home.browser.dispatchEvent(new Event("focus"));
  home.requests[2](authenticatedUser);
  await settleSession();
  assertNavigation(home, true);
});
