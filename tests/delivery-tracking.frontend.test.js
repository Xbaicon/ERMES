import test from "node:test";
import assert from "node:assert/strict";
import { createDeliveryTracking } from "../public/js/delivery-tracking.js";
import { createTrackingView, trackingLabels } from "../public/js/delivery-tracking-view.js";
import { configuredTiles, createTrackingMap, defaultTiles, periodSegments } from "../public/js/tracking-map.js";
import { createSessionEvents } from "../public/js/session-events.js";

const flush = () => new Promise((resolve) => setImmediate(resolve));
const fail = (status) => Object.assign(new Error("request failed"), { status });
const fix = (timestamp, accuracy = 5) => ({ timestamp, coords: { latitude: -23, longitude: -46, accuracy } });

function fakeLocks() {
  const held = new Set();
  return {
    held,
    async request(name, { ifAvailable }, callback) {
      if (held.has(name)) return callback(null);
      assert.equal(ifAvailable, true);
      held.add(name);
      try { return await callback({ name }); } finally { held.delete(name); }
    },
  };
}

function fixture(role = "courier", initialPermission = "granted", locks = fakeLocks()) {
  let now = Date.parse("2026-11-28T12:00:00.000Z");
  let sequence = 0;
  const timers = new Map();
  const watches = new Map();
  const callbacks = [];
  const calls = [];
  const display = {};
  const permission = Object.assign(new EventTarget(), { state: initialPermission });
  const clock = {
    setTimeout(listener, delay) { timers.set(++sequence, { listener, due: now + delay }); return sequence; },
    clearTimeout(id) { timers.delete(id); },
  };
  const tick = async (duration = 5_000) => {
    const end = now + duration;
    await flush();
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [id, timer] = next;
      now = timer.due;
      timers.delete(id);
      timer.listener();
      await flush();
    }
    now = end;
  };
  const scenario = {
    user: { id: 1, role },
    tracking: { state: "unavailable", activePeriodId: 41 },
    read: () => ({ tracking: scenario.tracking }),
    post: () => ({}),
    calls, display, watches, callbacks, timers, tick,
    now: () => now,
    changePermission(state) {
      permission.state = state;
      permission.dispatchEvent(new Event("change"));
    },
  };
  scenario.controller = createDeliveryTracking({
    role, userId: 1, clock, now: scenario.now,
    locks,
    permissions: initialPermission === null ? undefined : { query: async () => permission },
    geolocation: {
      watchPosition(success, error, options) {
        const id = ++sequence;
        callbacks.push({ success, error, options });
        watches.set(id, callbacks.at(-1));
        return id;
      },
      clearWatch(id) { watches.delete(id); },
    },
    view: {
      clear() { for (const key of Object.keys(display)) delete display[key]; },
      notice(value) { display.notice = value; },
      feedback(value, button) { Object.assign(display, { feedback: value, button }); },
      courier(state) { display.state = state; },
      participant(snapshot) { display.snapshot = snapshot; },
    },
    async api(path, options) {
      calls.push({ path, ...options });
      if (path === "/api/auth/me") return { user: scenario.user };
      if (options.method === "POST") return scenario.post(path, options);
      return scenario.read(path, options);
    },
  });
  scenario.posts = () => calls.filter(({ method }) => method === "POST");
  return scenario;
}

test("aceite permite a primeira solicitação; capturas únicas e periódicas enviam o período e o horário real", async () => {
  const s = fixture("courier", "prompt");
  s.controller.select(7, { accepted: true });
  await flush();
  assert.equal(s.watches.size, 1);
  s.changePermission("granted");
  s.controller.select(7);
  await s.tick(10_000);
  assert.equal(s.callbacks.length, 1);
  const when = s.now() - 1_000;
  s.callbacks[0].success(fix(when));
  await flush();
  assert.deepEqual(JSON.parse(s.posts()[0].body), {
    latitude: -23, longitude: -46, capturedAt: new Date(when).toISOString(), accuracyMeters: 5,
  });
  assert.equal(s.posts()[0].headers["X-ERMES-Tracking-Period"], "41");
  assert.equal(s.watches.size, 0);
  await s.tick(19_999);
  assert.equal(s.callbacks.length, 1);
  await s.tick(1);
  assert.equal(s.callbacks.length, 2);
  s.callbacks[1].success(fix(s.now(), NaN));
  await flush();
  assert.equal(Object.hasOwn(JSON.parse(s.posts()[1].body), "accuracyMeters"), false);
  assert.equal(s.timers.size, 1);
  s.controller.dispose();
  assert.equal(s.timers.size, 0);
});

test("permissão negada evita novos pedidos; revogação descarta a captura e nova concessão retoma", async () => {
  const s = fixture("courier", "prompt");
  s.controller.select(7, { accepted: true });
  await flush();
  s.callbacks[0].error({ code: 1 });
  s.changePermission("denied");
  await s.tick(90_000);
  assert.equal(s.callbacks.length, 1);
  assert.match(s.display.feedback, /negada ou revogada/);
  s.changePermission("granted");
  await flush();
  assert.equal(s.callbacks.length, 2);
  s.changePermission("prompt");
  await s.tick(30_000);
  s.callbacks[1].success(fix(s.now()));
  assert.equal(s.posts().length, 0);
  assert.equal(s.callbacks.length, 2);
  assert.equal(s.display.button, true);
  s.controller.enableLocation();
  await flush();
  assert.equal(s.callbacks.length, 3);
  s.controller.dispose();
});

test("sem Permissions API, negada aguarda ação explícita", async () => {
  const s = fixture("courier", null);
  s.controller.select(7, { accepted: true });
  await flush();
  s.callbacks[0].error({ code: 1 });
  await s.tick(45_000);
  assert.equal(s.callbacks.length, 1);
  assert.equal(s.display.button, true);
  s.controller.enableLocation();
  await flush();
  assert.equal(s.callbacks.length, 2);
  s.controller.dispose();
});

test("pausa, troca de período e perda de atribuição invalidam capturas e envios", async () => {
  const s = fixture();
  s.controller.select(7);
  await flush();
  s.tracking = { state: "paused", activePeriodId: null };
  await s.tick();
  assert.equal(s.display.state, "paused");
  assert.equal(s.watches.size, 0);
  s.callbacks[0].success(fix(s.now()));
  await flush();
  assert.equal(s.posts().length, 0);
  s.tracking = { state: "unavailable", activePeriodId: 42 };
  await s.tick();
  assert.equal(s.callbacks.length, 2);
  s.callbacks[1].success(fix(s.now()));
  let completePost;
  s.post = () => new Promise((resolve) => { completePost = resolve; });
  await flush();
  assert.equal(s.posts()[0].headers["X-ERMES-Tracking-Period"], "42");
  s.tracking = { state: "unavailable", activePeriodId: 43 };
  await s.tick();
  assert.equal(s.posts()[0].signal.aborted, true);
  assert.equal(s.watches.size, 1);
  s.read = () => { throw fail(404); };
  await s.tick();
  assert.equal(s.watches.size, 0);
  completePost();
  await flush();
  s.callbacks[2].success(fix(s.now()));
  assert.equal(s.posts().length, 1);
  assert.equal(s.timers.size, 0);
  assert.match(s.display.notice, /indisponível/);
  s.controller.dispose();
});

test("timeout, ausência de sinal e perda de rede permitem tentar novamente", async () => {
  const s = fixture();
  s.controller.select(7);
  await s.tick(15_000);
  assert.equal(s.watches.size, 0);
  assert.match(s.display.feedback, /demorou/);
  await s.tick(30_000);
  s.callbacks[1].error({ code: 2 });
  await flush();
  assert.match(s.display.feedback, /não conseguiu/);
  s.read = () => { throw new TypeError("Network error"); };
  await s.tick();
  assert.match(s.display.notice, /reconectar/);
  assert.equal(s.posts().length, 0);
  s.read = () => ({ tracking: s.tracking });
  s.post = () => { throw new TypeError("Network error"); };
  await s.tick();
  s.callbacks[2].success(fix(s.now()));
  await flush();
  assert.match(s.display.feedback, /Envio da posição indisponível/);
  s.controller.suspend({ offline: true });
  assert.match(s.display.notice, /Sem conexão/);
  assert.equal(s.timers.size, 0);
  s.controller.resume();
  await flush();
  assert.equal(s.calls.at(-2).path, "/api/auth/me");
  assert.equal(s.watches.size, 1);
  s.controller.dispose();
});

test("retorno ao primeiro plano revalida sessão e não aceita callback anterior", async () => {
  const s = fixture();
  s.controller.select(7);
  await flush();
  s.controller.suspend();
  s.user = { id: 2, role: "courier" };
  s.controller.resume();
  s.callbacks[0].success(fix(s.now()));
  await flush();
  assert.equal(s.calls.at(-1).path, "/api/auth/me");
  assert.equal(s.callbacks.length, 1);
  assert.equal(s.posts().length, 0);
  assert.equal(s.timers.size, 0);
  s.controller.dispose();
});

test("polling descarta resposta atrasada na troca de Entrega, revogação e logout", async () => {
  const s = fixture("client");
  let completeFirst;
  s.read = (path) => path.includes("/7/") ? new Promise((resolve) => { completeFirst = resolve; })
    : { tracking: { deliveryId: 8, state: "paused" } };
  s.controller.select(7);
  await flush();
  const oldRequest = s.calls.at(-1);
  s.controller.select(8);
  await flush();
  assert.equal(oldRequest.signal.aborted, true);
  assert.equal(s.display.snapshot.deliveryId, 8);
  s.read = () => { throw fail(404); };
  await s.tick();
  assert.equal(s.display.snapshot, undefined);
  assert.equal(s.timers.size, 0);
  completeFirst({ tracking: { deliveryId: 7, state: "updated" } });
  await flush();
  assert.equal(s.display.snapshot, undefined);
  let completeLast;
  s.read = () => new Promise((resolve) => { completeLast = resolve; });
  s.controller.select(9);
  await flush();
  s.controller.dispose();
  completeLast({ tracking: { deliveryId: 9 } });
  await flush();
  assert.deepEqual(s.display, {});
});

test("abas compartilham uma única captura efetiva e transferem a liderança", async () => {
  const locks = fakeLocks();
  const first = fixture("courier", "granted", locks);
  const second = fixture("courier", "granted", locks);
  first.controller.select(7);
  second.controller.select(7);
  await flush();
  assert.equal(first.watches.size + second.watches.size, 1);
  assert.equal(locks.held.size, 1);
  first.callbacks[0].success(fix(first.now()));
  await flush();
  assert.equal(first.posts().length + second.posts().length, 1);
  await second.tick(10_000);
  assert.equal(second.callbacks.length, 0);
  first.controller.suspend();
  await flush();
  await second.tick(5_000);
  assert.equal(second.watches.size, 1);
  second.callbacks[0].error({ code: 2 });
  await flush();
  assert.equal(locks.held.size, 0);
  first.controller.resume();
  await flush();
  assert.equal(first.watches.size, 1);
  first.controller.dispose();
  second.controller.dispose();
  await flush();
  assert.equal(locks.held.size, 0);
});

test("sem Web Locks não inicia captura simultânea insegura", async () => {
  const s = fixture("courier", "granted", null);
  s.controller.select(7);
  await s.tick(30_000);
  assert.equal(s.callbacks.length, 0);
  assert.equal(s.posts().length, 0);
  assert.match(s.display.feedback, /coordenada não está disponível/);
  s.controller.dispose();
});

function sessionBrowsers() {
  const browsers = new Set();
  const channels = new Set();
  const items = new Map();
  const create = () => {
    const browser = new EventTarget();
    browsers.add(browser);
    browser.localStorage = {
      getItem: (key) => items.get(key) ?? null,
      setItem(key, value) {
        items.set(key, value);
        for (const other of browsers) if (other !== browser) {
          const event = new Event("storage");
          Object.assign(event, { key, newValue: value });
          other.dispatchEvent(event);
        }
      },
    };
    browser.BroadcastChannel = class extends EventTarget {
      constructor(name) { super(); this.name = name; channels.add(this); }
      postMessage(value) {
        for (const other of channels) if (other !== this && other.name === this.name) {
          const event = new Event("message");
          event.data = value;
          other.dispatchEvent(event);
        }
      }
      close() { channels.delete(this); }
    };
    return browser;
  };
  return { create, items };
}

test("logout entre abas limpa mapa, invalida resposta atrasada e permite nova sessão", async () => {
  const browsers = sessionBrowsers();
  const oldTab = browsers.create();
  const otherTab = browsers.create();
  const oldSession = createSessionEvents({ browser: oldTab });
  const logout = createSessionEvents({ browser: otherTab });
  const s = fixture("client");
  let complete;
  s.read = () => new Promise((resolve) => { complete = resolve; });
  oldSession.subscribe(() => s.controller.dispose());
  s.controller.select(7);
  await flush();
  logout.announce();
  assert.deepEqual(s.display, {});
  complete({ tracking: { latestPosition: fix(s.now()), periods: [], state: "updated" } });
  await flush();
  assert.deepEqual(s.display, {});
  assert.equal(s.timers.size, 0);
  const fresh = createSessionEvents({ browser: oldTab });
  const valid = fixture("client");
  valid.controller.select(7);
  await flush();
  assert.equal(valid.display.snapshot.state, "unavailable");
  fresh.subscribe(() => valid.controller.dispose());
  logout.announce();
  assert.deepEqual(valid.display, {});
  assert.ok([...browsers.items.values()].every((value) => !value.includes("latitude")));
  oldSession.close();
  fresh.close();
  logout.close();
});

test("logout remoto aborta envio pendente e callback de captura anterior", async () => {
  const browsers = sessionBrowsers();
  const current = createSessionEvents({ browser: browsers.create() });
  const other = createSessionEvents({ browser: browsers.create() });
  const s = fixture("courier");
  let completePost;
  s.post = () => new Promise((resolve) => { completePost = resolve; });
  current.subscribe(() => s.controller.dispose());
  s.controller.select(7);
  await flush();
  s.callbacks[0].success(fix(s.now()));
  await flush();
  assert.equal(s.posts().length, 1);
  other.announce();
  assert.equal(s.posts()[0].signal.aborted, true);
  assert.deepEqual(s.display, {});
  completePost({});
  s.callbacks[0].success(fix(s.now()));
  await flush();
  assert.deepEqual(s.display, {});
  assert.equal(s.posts().length, 1);
  current.close();
  other.close();
});

function trackingDOM() {
  const document = { createElement: () => node() };
  function node() {
    return {
      textContent: "", hidden: false, style: {}, dataset: {}, children: [], ownerDocument: document,
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
    };
  }
  const nodes = Object.fromEntries(["status", "notice", "latest", "time", "coordinates", "coordinates-value", "history", "map", "map-message"].map((name) => [name, node()]));
  const list = node();
  nodes.history.querySelector = () => list;
  const root = { ...node(), querySelector: (selector) => nodes[selector.slice(15, -1)] };
  return { root, nodes, list };
}

const timedPosition = (minute, longitude, periodId = 41) => ({
  id: minute, capturedAt: new Date(Date.UTC(2026, 10, 28, 12, minute)).toISOString(),
  latitude: -23, longitude, periodId,
});

test("polling da empresa apresenta os cinco estados e preserva a última posição conhecida", async () => {
  const s = fixture("company");
  const { root, nodes, list } = trackingDOM();
  const view = createTrackingView(root, "company");
  const controller = createDeliveryTracking({
    role: "company", userId: 1, api: async (path) => path.endsWith("/me")
      ? { user: s.user } : { tracking: s.tracking },
    view, clock: {
      setTimeout(listener) { s.timers.set(1, { listener, due: s.now() + 5_000 }); return 1; },
      clearTimeout(id) { s.timers.delete(id); },
    },
  });
  const position = timedPosition(0, -46);
  const periods = [{ id: 41, courierId: 2, courierName: "<Motoboy>", startedAt: position.capturedAt,
    endedAt: null, positions: [position] }];
  const states = ["unavailable", "updated", "stale", "paused", "ended"];
  s.tracking = { state: states[0], latestPosition: null, periods: [] };
  controller.select(7);
  await flush();
  assert.equal(nodes.status.textContent, trackingLabels.unavailable);
  assert.match(nodes.latest.textContent, /Nenhuma posição/);
  for (const state of states.slice(1)) {
    s.tracking = { state, latestPosition: position, periods };
    const { listener } = s.timers.get(1);
    s.timers.delete(1);
    await listener();
    assert.equal(nodes.status.dataset.state, state);
    assert.equal(nodes.status.textContent, trackingLabels[state]);
    assert.match(nodes.latest.textContent, state === "updated" ? /Posição corrente/ : /Última posição conhecida/);
    assert.match(nodes.latest.textContent, /período #41/);
    assert.match(nodes["coordinates-value"].textContent, /-23\.000000, -46\.000000/);
    assert.equal(nodes.time.textContent, "Última atualização exibida: 28/11/2026 às 09:00:00");
    assert.equal(list.children[0].children[0].textContent, "Período #41 · <Motoboy> (#2)");
    assert.match(nodes["map-message"].textContent, /Mapa indisponível/);
  }
  controller.dispose();
  assert.deepEqual(list.children, []);
  assert.equal(nodes.latest.textContent, "");
  assert.equal(nodes.time.textContent, "");
  assert.equal(nodes["coordinates-value"].textContent, "");
  assert.equal(nodes.coordinates.hidden, true);
});

test("marcador e horário seguem o período ativo sem substituir a posição global futura", () => {
  const { root, nodes } = trackingDOM();
  const markers = [];
  const map = { fitBounds() {}, panInside() {}, remove() {} };
  const leaflet = {
    map: () => map,
    layerGroup: () => ({ addTo: () => ({ clearLayers() {} }) }),
    marker: (point, options) => { markers.push({ point, options }); return { addTo() {} }; },
    circleMarker: () => ({ addTo() {} }),
    polyline: () => ({ addTo() {} }),
  };
  const view = createTrackingView(root, "company", leaflet, { url: "" });
  const former = { ...timedPosition(60, -46, 41), courierId: 2 };
  const active = { ...timedPosition(1, -47, 42), courierId: 3 };
  const periods = [
    { id: 41, courierId: 2, courierName: "Anterior", startedAt: former.capturedAt,
      endedAt: former.capturedAt, positions: [former] },
    { id: 42, courierId: 3, courierName: "Atual", startedAt: active.capturedAt,
      endedAt: null, positions: [active] },
  ];
  const tracking = { state: "updated", activePeriodId: 42,
    latestPosition: former, activePeriodPosition: active, periods };
  view.participant(tracking);
  assert.equal(nodes.status.dataset.state, "updated");
  assert.match(nodes.latest.textContent, /Posição do período ativo · período #42/);
  assert.match(nodes.latest.textContent, /período #42 · motoboy Atual \(#3\)/);
  assert.equal(nodes["coordinates-value"].textContent, "-23.000000, -47.000000");
  assert.deepEqual(markers.at(-1).point, [-23, -47]);
  assert.match(markers.at(-1).options.title,
    /Posição do período ativo · período #42 · motoboy Atual \(#3\) · 28\/11\/2026 às 09:01:00/);
  assert.equal(tracking.latestPosition, former);

  view.participant({ ...tracking, state: "stale" });
  assert.equal(nodes.status.dataset.state, "stale");
  assert.match(nodes.latest.textContent, /Última posição do período ativo/);
  assert.deepEqual(markers.at(-1).point, [-23, -47]);
  assert.match(markers.at(-1).options.title, /Última posição do período ativo · período #42/);

  view.participant({ ...tracking, state: "unavailable", activePeriodPosition: null,
    periods: [periods[0], { ...periods[1], positions: [] }] });
  assert.equal(nodes.status.dataset.state, "unavailable");
  assert.match(nodes.latest.textContent, /Última posição conhecida · período #41/);
  assert.match(nodes.latest.textContent, /período #41 · motoboy Anterior \(#2\)/);
  assert.equal(nodes["coordinates-value"].textContent, "-23.000000, -46.000000");
  assert.deepEqual(markers.at(-1).point, [-23, -46]);
  assert.match(markers.at(-1).options.title,
    /Última posição conhecida · período #41 · motoboy Anterior \(#2\) · 28\/11\/2026 às 10:00:00/);

  for (const state of ["paused", "ended"]) {
    view.participant({ ...tracking, state, activePeriodId: null, activePeriodPosition: null });
    assert.equal(nodes.status.dataset.state, state);
    assert.match(nodes.latest.textContent, /Última posição conhecida.*período #41/);
    assert.deepEqual(markers.at(-1).point, [-23, -46]);
  }
});

test("Leaflet desenha marcador e linhas independentes por período e por lacuna", () => {
  const events = {};
  const lines = [];
  const marks = [];
  const messages = [];
  const panned = [];
  let removed = false;
  const map = { fitBounds() {}, panInside(point) { panned.push(point); }, remove() { removed = true; } };
  const layer = () => ({ addTo: () => map });
  const leaflet = {
    map: () => map,
    layerGroup: () => ({ addTo: () => ({ clearLayers() {} }) }),
    tileLayer: (url, options) => {
      assert.equal(url, "/tiles/{z}/{x}/{y}");
      assert.equal(options.attribution, "Tiles Teste");
      assert.equal(options.referrerPolicy, "strict-origin-when-cross-origin");
      const tiles = { on(name, callback) { events[name] = callback; return tiles; }, addTo() {} };
      return tiles;
    },
    marker: (point) => { marks.push(point); return layer(); },
    circleMarker: () => layer(),
    polyline: (points, options) => { lines.push({ points, options }); return layer(); },
  };
  const first = [timedPosition(0, -46), timedPosition(1, -45), timedPosition(3, -44), timedPosition(4, -43)];
  const second = [timedPosition(5, -42, 42), timedPosition(6, -41, 42)];
  const element = { hidden: true };
  const renderer = createTrackingMap({ element, leaflet, setMessage: (value) => messages.push(value),
    tiles: { url: "/tiles/{z}/{x}/{y}", attribution: "Tiles Teste" } });
  renderer.render({ latestPosition: second.at(-1), periods: [{ positions: first }, { positions: second }] });
  assert.deepEqual(lines.map(({ points }) => points), [...periodSegments(first), ...periodSegments(second)]);
  assert.equal(lines.length, 3);
  assert.notEqual(lines[0].options.color, lines[2].options.color);
  assert.deepEqual(marks, [[-23, -41]]);
  const later = timedPosition(7, -40, 42);
  renderer.render({ latestPosition: later, periods: [{ positions: first }, { positions: [...second, later] }] });
  assert.deepEqual(panned, [[-23, -40]]);
  const failed = {};
  events.tileerror({ tile: failed });
  assert.match(messages.at(-1), /Mapa base indisponível/);
  events.tileload({ tile: {} });
  assert.match(messages.at(-1), /Mapa base indisponível/);
  events.tileunload({ tile: failed });
  assert.equal(messages.at(-1), "");
  renderer.clear();
  assert.equal(element.hidden, true);
  assert.equal(removed, true);
});

test("provedor configurável exige atribuição; ausência de URL desativa os tiles", () => {
  const tags = new Map();
  const document = {
    querySelector: (selector) => tags.get(selector),
    createElement: () => ({
      get innerHTML() { return this.textContent.replaceAll("<", "&lt;").replaceAll(">", "&gt;"); },
    }),
  };
  assert.equal(configuredTiles(document), defaultTiles);
  const url = 'meta[name="ermes-map-tile-url"]';
  tags.set(url, { content: "/tiles/{z}/{x}/{y}" });
  assert.deepEqual(configuredTiles(document), { url: "" });
  tags.set('meta[name="ermes-map-tile-attribution"]', { content: " <Provedor> " });
  assert.equal(configuredTiles(document).attribution, "&lt;Provedor&gt;");
  assert.equal(configuredTiles(document).url, "/tiles/{z}/{x}/{y}");
  assert.equal(configuredTiles(document).inspectResponses, false);
  tags.get(url).content = "";
  assert.deepEqual(configuredTiles(document), { url: "" });
});

test("tiles: status HTTP, x-blocked, CORS, rede, falha parcial e recuperação", async () => {
  const originalDocument = globalThis.document;
  const handlers = new Map();
  const responses = [];
  const requests = [];
  const messages = [];
  const revoked = [];
  let layer;
  let serial = 0;
  const urls = { createObjectURL(blob) { return `blob:test-${++serial}-${blob.valid}`; },
    revokeObjectURL(url) { revoked.push(url); } };
  globalThis.document = { createElement() {
    return { alt: "", set src(url) { this.url = url;
      queueMicrotask(() => (url.endsWith("-false") ? this.onerror : this.onload)?.()); } };
  } };
  const leaflet = {
    map: () => ({ fitBounds() {}, remove() {} }),
    layerGroup: () => ({ addTo() { return { clearLayers() {} }; } }),
    tileLayer: (url, options) => {
      assert.equal(url, defaultTiles.url);
      assert.equal(options.referrerPolicy, "strict-origin-when-cross-origin");
      layer = { getTileUrl: ({ x }) => `https://tile.openstreetmap.org/1/${x}/1.png`,
        on(name, fn) { const callbacks = handlers.get(name) || []; callbacks.push(fn); handlers.set(name, callbacks);
          return this; }, addTo() {} };
      return layer;
    },
    marker: () => ({ addTo() {} }),
    circleMarker: () => ({ addTo() {} }),
    polyline: () => ({ addTo() {} }),
  };
  const emit = (name, tile) => { for (const fn of handlers.get(name) || []) fn({ tile }); };
  const renderer = createTrackingMap({ element: { hidden: true }, leaflet, objectUrls: urls,
    setMessage: (message) => messages.push(message),
    fetchTile(url, options) { requests.push({ url, options });
      return new Promise((resolve, reject) => responses.push({ resolve, reject })); } });
  const tick = async () => { await flush(); await flush(); };
  const response = (status, blocked = null, valid = true) => ({ ok: status < 400,
    headers: { get(name) { assert.equal(name, "x-blocked"); return blocked; } },
    blob: async () => ({ valid }) });
  const tile = async (x) => {
    const img = layer.createTile({ x }, (error, element) => emit(error ? "tileerror" : "tileload", element));
    await tick();
    assert.equal(requests.at(-1).url, `https://tile.openstreetmap.org/1/${x}/1.png`);
    assert.equal(requests.at(-1).options.mode, "cors");
    assert.equal(requests.at(-1).options.credentials, "omit");
    assert.equal(requests.at(-1).options.cache, "default");
    assert.equal(requests.at(-1).options.referrerPolicy, "strict-origin-when-cross-origin");
    return img;
  };
  try {
    const point = timedPosition(0, -46);
    renderer.render({ latestPosition: point, periods: [{ positions: [point] }] });
    const normal = await tile(1);
    responses.at(-1).resolve(response(200)); await tick();
    assert.equal(messages.at(-1), "");
    emit("tileunload", normal);
    const blocked403 = await tile(2);
    responses.at(-1).resolve(response(403)); await tick();
    // With only this tile visible, the same failure represents a complete base-map outage.
    assert.match(messages.at(-1), /incompleto/);
    const healthy = await tile(3);
    responses.at(-1).resolve(response(200)); await tick();
    assert.match(messages.at(-1), /incompleto/);
    const blocked200 = await tile(4);
    responses.at(-1).resolve(response(200, "policy")); await tick();
    assert.match(messages.at(-1), /incompleto/);
    emit("tileunload", blocked403);
    assert.match(messages.at(-1), /incompleto/);
    emit("tileunload", blocked200);
    assert.equal(messages.at(-1), "");
    const cors = await tile(5);
    responses.at(-1).reject(new TypeError("CORS blocked")); await tick();
    assert.match(messages.at(-1), /incompleto/);
    const network = await tile(6);
    responses.at(-1).reject(new TypeError("Network failure")); await tick();
    assert.match(messages.at(-1), /incompleto/);
    emit("tileunload", cors);
    emit("tileunload", network);
    assert.equal(messages.at(-1), "");
    const invalid = await tile(7);
    responses.at(-1).resolve(response(200, null, false)); await tick();
    assert.match(messages.at(-1), /incompleto/);
    emit("tileunload", invalid);
    const recovered = await tile(7);
    responses.at(-1).resolve(response(200)); await tick();
    assert.equal(messages.at(-1), "");
    const hiddenHeader = await tile(9);
    // A 200 error image with an unexposed x-blocked header is indistinguishable here.
    responses.at(-1).resolve(response(200)); await tick();
    assert.equal(messages.at(-1), "");
    assert.equal(requests.length, 9); // One fetch per tile, including the retry.
    const late = await tile(8);
    renderer.clear();
    emit("tileunload", late);
    responses.at(-1).resolve(response(403)); await tick();
    assert.equal(messages.at(-1), "");
    assert.ok(requests.at(-1).options.signal.aborted);
    emit("tileunload", hiddenHeader); emit("tileunload", healthy); emit("tileunload", recovered);
    assert.ok(revoked.length >= 3);
  } finally { globalThis.document = originalDocument; }
});

test("mapa aguarda dimensões ao iniciar oculto e recalcula ao revelar a seção", () => {
  const calls = [];
  let resize;
  class Observer {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect() { calls.push("desconectou"); }
  }
  const map = {
    invalidateSize() { calls.push("redimensionou"); },
    fitBounds(points) { calls.push(points); },
    remove() { calls.push("removeu"); },
  };
  const element = { hidden: true, clientWidth: 0 };
  const leaflet = {
    map: () => map,
    layerGroup: () => ({ addTo: () => ({ clearLayers() {} }) }),
    marker: () => ({ addTo() {} }),
  };
  const view = createTrackingMap({ element, leaflet, setMessage() {}, tiles: { url: "" }, Observer });
  const position = timedPosition(0, -46);
  view.render({ latestPosition: position, periods: [] });
  assert.deepEqual(calls, []);
  element.clientWidth = 320;
  resize();
  assert.deepEqual(calls, ["redimensionou", [[-23, -46]]]);
  element.clientWidth = 500;
  resize();
  assert.deepEqual(calls, ["redimensionou", [[-23, -46]], "redimensionou"]);
  view.clear();
  resize();
  assert.deepEqual(calls.slice(-2), ["desconectou", "removeu"]);
});
