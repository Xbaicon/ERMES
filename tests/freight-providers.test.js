import assert from "node:assert/strict";
import test from "node:test";
import { calculateFreightFromRoute, DEFAULT_FREIGHT_CONFIG } from "../src/freight.js";
import { assessGeocoding, geocodeAddress, limitExternalUse, lookupPostalCode,
  motorcycleRoute, normalizePostalCode, normalizeBrazilianState, assessHouseNumber, verifyAdjustedLocation } from "../src/freight-providers.js";

const address = { postalCode: "01001000", state: "SP", city: "São Paulo", neighborhood: "Sé",
  street: "Praça da Sé", number: "10", complement: "" };
const found = { postcode: "01001-000", state_code: "SP", city: "São Paulo", suburb: "Sé",
  street: "Praça da Sé", housenumber: "10", country_code: "br", result_type: "building",
  lat: -23.5501, lon: -46.6339, rank: { confidence: 1, match_type: "full_match" } };
const response = (body) => ({ ok: true, json: async () => body });

test("ViaCEP normaliza CEP, não inventa número e trata retorno inválido sem rede real", async () => {
  assert.equal(normalizePostalCode(" 01001-000 "), "01001000");
  assert.throws(() => normalizePostalCode("0100100"), /CEP/);
  const result = await lookupPostalCode("01001-000", { fetchImpl: async (url) => {
    assert.equal(url, "https://viacep.com.br/ws/01001000/json/");
    return response({ cep: "01001-000", logradouro: "Praça da Sé", localidade: "São Paulo", uf: "SP" });
  } });
  assert.deepEqual(result, { postalCode: "01001000", street: "Praça da Sé", neighborhood: "",
    city: "São Paulo", state: "SP" });
  await assert.rejects(lookupPostalCode("12345678", { fetchImpl: async () => response({ erro: true }) }), /não encontrado/);
  await assert.rejects(lookupPostalCode("87654321", { fetchImpl: async () => response({ cep: 87654321 }) }), /inválida/);
  await assert.rejects(lookupPostalCode("11111111", { fetchImpl: async () => { throw new Error("network"); } }), /indisponível/);
});

test("candidatos homônimos distintos continuam separados; confiança alta não corrige CEP errado", async () => {
  const good = assessGeocoding(address, found);
  assert.equal(good.eligible, true);
  assert.equal(assessGeocoding(address, { ...found, postcode: "99999-999" }).eligible, false);
  assert.equal(assessGeocoding(address, { ...found, result_type: "city" }).eligible, false);
  assert.equal(assessGeocoding(address, { ...found, housenumber: undefined }).eligible, false);
  assert.deepEqual(assessGeocoding(address, { ...found, suburb: undefined }).unverified, ["bairro"]);
  const prior = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  try {
    const candidates = await geocodeAddress(address, { fetchImpl: async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get("format"), "json");
      assert.equal(parsed.pathname, "/v1/geocode/search");
      assert.equal(parsed.searchParams.get("housenumber"), "10");
      assert.equal(parsed.searchParams.get("postcode"), "01001000");
      assert.equal(parsed.searchParams.get("filter"), "countrycode:br");
      return response({ results: [found, { ...found, lat: found.lat + 0.00001 },
        { ...found, lat: found.lat + 0.5 }, { ...found, postcode: "99999-999" }] });
    } });
    await assert.rejects(geocodeAddress(address, { fetchImpl: async () => response({ features: [] }) }), /inválida/);
    assert.deepEqual(await geocodeAddress(address, { fetchImpl: async () => response({ results: [] }) }), []);
    assert.equal(candidates.length, 3);
    assert.equal(candidates[0].eligible, true);
    assert.equal(candidates[1].eligible, true);
    assert.equal(candidates[2].eligible, false);
  } finally {
    if (prior === undefined) delete process.env.GEOAPIFY_API_KEY; else process.env.GEOAPIFY_API_KEY = prior;
  }
});

test("rota aceita somente motocicleta e unidades métricas; aritmética preserva frações", async () => {
  const prior = process.env.GEOAPIFY_API_KEY;
  delete process.env.GEOAPIFY_API_KEY;
  await assert.rejects(motorcycleRoute({ latitude: -23, longitude: -46 },
    { latitude: -23.1, longitude: -46.1 }, { fetchImpl: async () => { throw new Error("should not fetch"); } }), /indisponível/);
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const origin = { latitude: -23, longitude: -46 };
  const destination = { latitude: -23.1, longitude: -46.1 };
  try {
    const route = await motorcycleRoute(origin, destination, { fetchImpl: async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/v1/routing");
      assert.equal(parsed.searchParams.get("format"), "json");
      assert.equal(parsed.searchParams.get("units"), "metric");
      assert.equal(parsed.searchParams.get("mode"), "motorcycle");
      assert.equal(parsed.searchParams.get("waypoints"), "-23,-46|-23.1,-46.1");
      return response({ results: [{ distance: 6394, distance_units: "meters", time: 458.825 }] });
    } });
    assert.deepEqual(route, { distanceMeters: 6394, durationSeconds: 458.825 });
    for (const result of [[], [{ distance: NaN, distance_units: "meters", time: 1 }],
      [{ distance: 1, distance_units: "kilometers", time: 1 }],
      [{ distance: 1, distance_units: "meters", time: -1 }]]) {
      await assert.rejects(motorcycleRoute(origin, destination,
        { fetchImpl: async () => response({ results: result }) }), /rota válida/);
    }
    const quote = calculateFreightFromRoute({ weightKg: 0.5, ...route });
    assert.equal(quote.totalCents, 849);
    assert.equal(quote.distanceKm, 6.394);
    assert.equal(quote.estimatedMinutes, 458.825 / 60);
    assert.equal(calculateFreightFromRoute({ weightKg: 12, distanceMeters: 0,
      durationSeconds: 0 }).weightCents, DEFAULT_FREIGHT_CONFIG.from8To12KgCents);
    assert.throws(() => calculateFreightFromRoute({ weightKg: 12.001, ...route }), /12 kg/);
  } finally {
    if (prior === undefined) delete process.env.GEOAPIFY_API_KEY; else process.env.GEOAPIFY_API_KEY = prior;
  }
});

test("cota pública limita uso repetido inclusive no backend", () => {
  const identity = `quota-${Date.now()}-${Math.random()}`;
  for (let i = 0; i < 8; i++) limitExternalUse("public", identity);
  assert.throws(() => limitExternalUse("public", identity), /Muitas consultas/);
});

test("ranking exige precisão de edifício e confiança válida nos níveis disponíveis", () => {
  for (const rank of [undefined, {}, { confidence: 0, match_type: "full_match" },
    { confidence: 1, match_type: "match_by_city_or_disrict" },
    { confidence: 1, match_type: "match_by_street" }, { ...found.rank, confidence_building_level: 0 },
    { ...found.rank, confidence: 1.5 }, { ...found.rank, match_type: "unknown" }]) {
    assert.equal(assessGeocoding(address, { ...found, rank }).eligible, false);
  }
});

test("resultado geográfico equivalente preserva o candidato de melhor qualidade", async () => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const invalid = { ...found, rank: { confidence: 0, match_type: "full_match" } };
  const lower = { ...found, rank: { confidence: 0.5, match_type: "full_match" } };
  const distant = { ...found, lat: found.lat + 0.5 };
  const wrongPostcode = { ...found, postcode: "99999-999" };
  const query = (results) => geocodeAddress(address, { fetchImpl: async () => response({ results }) });
  try {
    for (const results of [[invalid, found], [found, invalid], [lower, found], [found, lower]]) {
      const candidates = await query(results);
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0].eligible, true);
      assert.equal(candidates[0].confidence, 1);
    }
    const invalidOnly = await query([invalid, { ...invalid, rank: { confidence: 0.1, match_type: "match_by_street" } }]);
    assert.equal(invalidOnly.length, 1);
    assert.equal(invalidOnly[0].eligible, false);
    const separate = await query([invalid, wrongPostcode, distant, found]);
    assert.equal(separate.length, 3);
    assert.equal(separate.filter((candidate) => candidate.eligible).length, 2);
    assert.equal(separate.some((candidate) => candidate.interpreted.postalCode === "99999-999"), true);
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("rota aceita grafias métricas e rejeita unidades e distâncias inválidas", async () => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const point = { latitude: -23, longitude: -46 };
  try {
    for (const units of ["Meters", "meters", "m", " Meters "]) {
      const route = await motorcycleRoute(point, point, { fetchImpl: async () =>
        response({ results: [{ distance: 6394.125, distance_units: units, time: 458.825 }] }) });
      assert.equal(route.distanceMeters, 6394.125);
    }
    for (const units of ["kilometers", "miles", undefined, "unknown"]) {
      await assert.rejects(motorcycleRoute(point, point, { fetchImpl: async () =>
        response({ results: [{ distance: 6394, distance_units: units, time: 458.825 }] }) }), /rota válida/);
    }
    for (const distance of [-1, Infinity, "6394", NaN]) {
      await assert.rejects(motorcycleRoute(point, point, { fetchImpl: async () =>
        response({ results: [{ distance, distance_units: "Meters", time: 458.825 }] }) }), /rota válida/);
    }
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("CEP compartilha consultas, limita visitantes e recupera cota após a janela", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120000 });
  let calls = 0;
  const options = { identity: "visitor", fetchImpl: async () => {
    calls++;
    return response({ cep: "22222222" });
  } };
  await Promise.all(Array.from({ length: 8 }, () => lookupPostalCode("22222222", options)));
  assert.equal(calls, 1);
  await assert.rejects(lookupPostalCode("22222222", options), { statusCode: 429 });
  await lookupPostalCode("22222222", { ...options, identity: "other" });
  t.mock.timers.tick(60001);
  await lookupPostalCode("22222222", options);
  assert.equal(calls, 1);
  t.mock.timers.tick(300001);
  await lookupPostalCode("22222222", options);
  assert.equal(calls, 2);
  for (let i = 0; i < 119; i++) limitExternalUse("postal-global", "all");
  await assert.rejects(lookupPostalCode("33333333", options), { statusCode: 429 });
});

test("busca por logradouro recupera referência aproximada sem substituir o CEP ou número", async () => {
  const prior = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const cadastral = { ...address, street: "Rua Fictícia dos Testes" };
  const reference = { ...found, street: cadastral.street, postcode: undefined, housenumber: undefined,
    bbox: { lat1: -23.551, lon1: -46.635, lat2: -23.549, lon2: -46.633 },
    result_type: "street", rank: { confidence: 0.8, match_type: "match_by_street", confidence_street_level: 0.9 } };
  try {
    const calls = [];
    const locations = await geocodeAddress(cadastral, { fetchImpl: async (url) => {
      const params = new URL(url).searchParams;
      calls.push(params);
      return response({ results: params.has("postcode") ? [] : [reference] });
    } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].get("housenumber"), "10");
    assert.equal(calls[1].has("housenumber"), false);
    assert.equal(locations[0].kind, "approximate");
    assert.equal(locations[0].interpreted.postalCode, null);
    assert.ok(locations[0].mismatch.includes("número"));
    for (const change of [
      { city: "Outro Município" }, { state_code: "RJ" }, { suburb: "Outro Bairro" },
      { city: undefined }, { suburb: undefined }, { result_type: "city" },
      { rank: { ...reference.rank, confidence: 0 } },
    ]) assert.equal(assessGeocoding(cadastral, { ...reference, ...change }).kind, "incompatible");
  } finally {
    if (prior === undefined) delete process.env.GEOAPIFY_API_KEY; else process.env.GEOAPIFY_API_KEY = prior;
  }
});

test("timeout da busca completa aciona alternativa e mantém validação cadastral", async () => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const calls = [];
  const timedOut = Object.assign(new Error("fixture timeout"), { name: "TimeoutError" });
  try {
    const results = await geocodeAddress(address, { fetchImpl: async (url) => {
      const params = new URL(url).searchParams;
      calls.push(params);
      if (params.has("housenumber")) throw timedOut;
      return response({ results: [found] });
    } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].get("postcode"), address.postalCode);
    assert.equal(calls[1].has("postcode"), false);
    assert.equal(results[0].kind, "precise");
    assert.equal(results[0].interpreted.number, address.number);
    assert.equal(results[0].interpreted.postalCode, "01001-000");
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("alternativa recebe até vinte segundos e respeita orçamento total", async (t) => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const actualTimeout = AbortSignal.timeout;
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    timeouts.push(milliseconds);
    return actualTimeout(milliseconds);
  });
  let now = Date.now();
  t.mock.method(performance, "now", () => now);
  try {
    const results = await geocodeAddress(address, { fetchImpl: async (url, { signal }) => {
      assert.equal(signal.aborted, false);
      if (new URL(url).searchParams.has("housenumber")) {
        now += 15_000;
        throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
      }
      now += 12_852;
      return response({ results: [found] });
    } });
    assert.equal(results[0].eligible, true);
    assert.deepEqual(timeouts, [15_000, 20_000]);
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("timeout duplo falha, autenticação e limite não repetem, alternativa incompatível não confirma", async () => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const timeout = Object.assign(new Error("timeout"), { name: "TimeoutError" });
  try {
    let calls = 0;
    await assert.rejects(geocodeAddress(address, { fetchImpl: async () => {
      calls++;
      throw timeout;
    } }), (error) => error.kind === "timeout" && error.statusCode === 503);
    assert.equal(calls, 2);
    for (const [status, kind] of [[401, "authentication"], [403, "authentication"], [429, "rate_limit"]]) {
      calls = 0;
      await assert.rejects(geocodeAddress(address, { fetchImpl: async () => {
        calls++;
        return { ok: false, status };
      } }), (error) => error.kind === kind && error.statusCode === 503);
      assert.equal(calls, 1);
    }
    calls = 0;
    const incompatible = await geocodeAddress(address, { fetchImpl: async (url) => {
      calls++;
      if (new URL(url).searchParams.has("housenumber")) throw timeout;
      return response({ results: [{ ...found, street: "Outra rua", postcode: "99999-999" }] });
    } });
    assert.equal(calls, 2);
    assert.deepEqual(incompatible, []);
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("normalização das 27 UFs aceita sigla ou nome e rejeita contradições", () => {
  const states = [
    ["AC", "Acre"], ["AL", "Alagoas"], ["AP", "Amapá"], ["AM", "Amazonas"], ["BA", "Bahia"],
    ["CE", "Ceará"], ["DF", "Distrito Federal"], ["ES", "Espírito Santo"], ["GO", "Goiás"],
    ["MA", "Maranhão"], ["MT", "Mato Grosso"], ["MS", "Mato Grosso do Sul"], ["MG", "Minas Gerais"],
    ["PA", "Pará"], ["PB", "Paraíba"], ["PR", "Paraná"], ["PE", "Pernambuco"], ["PI", "Piauí"],
    ["RJ", "Rio de Janeiro"], ["RN", "Rio Grande do Norte"], ["RS", "Rio Grande do Sul"],
    ["RO", "Rondônia"], ["RR", "Roraima"], ["SC", "Santa Catarina"], ["SP", "São Paulo"],
    ["SE", "Sergipe"], ["TO", "Tocantins"],
  ];
  for (const [code, name] of states) {
    const plain = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replaceAll(" ", "  ");
    for (const variant of [name, plain, code.toLowerCase()]) {
      assert.equal(normalizeBrazilianState(undefined, ` ${variant} `), code);
      assert.equal(normalizeBrazilianState(code.toLowerCase(), variant), code);
    }
    assert.equal(normalizeBrazilianState(code, " "), code);
    assert.equal(normalizeBrazilianState(" ", name), code);
    assert.equal(normalizeBrazilianState(code, code === "SP" ? "Bahia" : "São Paulo"), null);
    const candidate = assessGeocoding({ ...address, state: code }, { ...found, state_code: undefined, state: name });
    assert.equal(candidate.eligible, true);
  }
  for (const name of [undefined, "Nordeste", "Norte", "Sudeste", "Estado desconhecido"]) {
    assert.equal(normalizeBrazilianState(undefined, name), null);
    assert.equal(assessGeocoding(address, { ...found, state_code: undefined, state: name }).kind, "incompatible");
  }
  assert.equal(normalizeBrazilianState("XX", "São Paulo"), null);
});

test("numeração diferencia equivalência, ausência e contradição preservando identificadores", () => {
  for (const [expected, value] of [["10", "0010"], ["10A", "010 a"], ["10/2", " 10/2 "]]) {
    assert.equal(assessHouseNumber(expected, value), "matching");
  }
  for (const missing of [undefined, null, "", "  "]) assert.equal(assessHouseNumber("9000", missing), "unknown");
  for (const [expected, value] of [["9000", "10"], ["10A", "10B"], ["10/2", "102"], ["10-A", "10A"], ["10", "10 fundos"]]) {
    assert.equal(assessHouseNumber(expected, value), "contradictory");
  }
});

test("ajuste exige referência compacta, limita deslocamento e verifica número e UF na reversa", async () => {
  const prior = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  const cadastral = { ...address, street: "Rua Fictícia de Revisão", number: "9000" };
  const reference = { ...found, street: cadastral.street, housenumber: undefined, result_type: "street",
    bbox: { lat1: -23.551, lon1: -46.635, lat2: -23.549, lon2: -46.633 },
    rank: { confidence: 0.95, confidence_street_level: 1, match_type: "match_by_street" } };
  try {
    const [initial] = await geocodeAddress(cadastral, { fetchImpl: async () => response({ results: [reference] }) });
    assert.equal(initial.kind, "approximate");
    const selection = { latitude: reference.lat + 0.0001, longitude: reference.lon };
    const reverse = { ...reference, lat: selection.latitude, lon: selection.longitude, state_code: undefined,
      state: "Sao Paulo", result_type: "building" };
    for (const [number, match] of [["09000", "matching"], [undefined, "unknown"]]) {
      const result = await verifyAdjustedLocation(cadastral, initial, selection, { fetchImpl: async () =>
        response({ results: [{ ...reverse, housenumber: number }] }) });
      assert.equal(result.numberMatch, match);
      assert.equal(result.reverseEvidence.state, "SP");
      assert.equal(result.validationVersion, 2);
    }
    for (const change of [{ housenumber: "10" }, { street: "Rua Fictícia de Revisão Nova" },
      { suburb: "Outro bairro" }, { state_code: "BA", state: "São Paulo" }, { city: "Santos" }]) {
      await assert.rejects(verifyAdjustedLocation(cadastral, initial, selection, { fetchImpl: async () =>
        response({ results: [{ ...reverse, ...change }] }) }), { statusCode: 422 });
    }
    await assert.rejects(verifyAdjustedLocation(cadastral, initial, { ...selection, longitude: reference.lon + 0.03 },
      { fetchImpl: async () => { assert.fail("deslocamento excessivo deve falhar antes da reversa"); } }), { statusCode: 422 });
    for (const change of [{ bbox: undefined }, { bbox: { lat1: -24, lon1: -47, lat2: -23, lon2: -46 } },
      { result_type: "city" }, { rank: { confidence: 0.7, match_type: "match_by_street" } }]) {
      assert.equal(assessGeocoding(cadastral, { ...reference, ...change }).kind, "incompatible");
    }
    const narrow = { ...initial, adjustmentReference: { ...initial.adjustmentReference,
      bounds: { lat1: reference.lat - 0.00001, lat2: reference.lat + 0.00001,
        lon1: reference.lon - 0.00001, lon2: reference.lon + 0.00001 } } };
    await assert.rejects(verifyAdjustedLocation(cadastral, narrow, { ...selection, latitude: reference.lat + 0.0006 }), { statusCode: 422 });
  } finally {
    if (prior === undefined) delete process.env.GEOAPIFY_API_KEY; else process.env.GEOAPIFY_API_KEY = prior;
  }
});

test("prazo monotônico cobre leitura, processamento e limite final", async (t) => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  let now = 0;
  t.mock.method(performance, "now", () => now);
  try {
    for (const [readEnd, processingEnd, withinBudget] of [
      [27_852, 27_852, true], [34_999, 34_999, true],
      [35_001, 35_001, false], [36_000, 36_000, false], [34_999, 35_001, false],
    ]) {
      now = 0;
      const result = geocodeAddress(address, { fetchImpl: async (url) => {
        if (url.searchParams.has("postcode")) {
          now = 15_000;
          throw new DOMException("timeout", "TimeoutError");
        }
        return { ok: true, json: async () => {
          now = readEnd;
          return { results: [{ ...found, get place_id() { now = processingEnd; return "fixture"; } }] };
        } };
      } });
      if (withinBudget) assert.equal((await result)[0].eligible, true);
      else await assert.rejects(result, { kind: "timeout", statusCode: 503 });
    }
    assert.equal((await geocodeAddress(address, { fetchImpl: async () => response({ results: [found] }) }))[0].eligible, true);
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("consulta compartilhada respeita o tempo restante de cada solicitante", async (t) => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const primary = Promise.withResolvers();
  const alternative = Promise.withResolvers();
  const started = Promise.withResolvers();
  let sharedCalls = 0;
  const options = { fetchImpl: async (url) => {
    if (url.searchParams.has("postcode")) {
      return url.searchParams.get("housenumber") === "11" ? primary.promise : response({ results: [] });
    }
    sharedCalls++;
    started.resolve();
    return alternative.promise;
  } };
  try {
    const first = geocodeAddress({ ...address, number: "11" }, options);
    now = 19_000;
    const second = geocodeAddress(address, options);
    await started.promise;
    now = 20_000;
    primary.reject(new DOMException("timeout", "TimeoutError"));
    await new Promise((resolve) => setImmediate(resolve));
    now = 35_000;
    t.mock.timers.tick(15_000);
    await assert.rejects(first, { kind: "timeout" });
    alternative.resolve(response({ results: [found] }));
    assert.equal((await second)[0].eligible, true);
    assert.equal(sharedCalls, 1);
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("primeiro solicitante expira e segundo conclui a consulta compartilhada", async (t) => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  let now = 0;
  const timers = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    const timer = { callback, deadline: now + delay, cancelled: false };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => { timer.cancelled = true; });
  const primary = Promise.withResolvers();
  const alternative = Promise.withResolvers();
  let calls = 0;
  const fetchImpl = async (url, { signal }) => {
    if (url.searchParams.has("postcode")) {
      return url.searchParams.get("housenumber") === "11" ? primary.promise : response({ results: [] });
    }
    calls++;
    assert.equal(signal.aborted, false);
    return alternative.promise;
  };
  try {
    const first = geocodeAddress({ ...address, number: "11" }, { fetchImpl });
    now = 19_000;
    const second = geocodeAddress(address, { fetchImpl });
    await new Promise((resolve) => setImmediate(resolve));
    now = 20_000;
    primary.reject(new DOMException("timeout", "TimeoutError"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    now = 35_000;
    for (const timer of timers) {
      if (!timer.cancelled && timer.deadline <= now) timer.callback();
    }
    await assert.rejects(first, { kind: "timeout" });
    alternative.resolve(response({ results: [found] }));
    assert.equal((await second)[0].eligible, true);
    assert.equal(calls, 1);
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});

test("último solicitante cancela transporte e permite nova consulta", async (t) => {
  const previous = process.env.GEOAPIFY_API_KEY;
  process.env.GEOAPIFY_API_KEY = "test-placeholder";
  let now = 0;
  const timers = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    const timer = { callback, deadline: now + delay, cancelled: false };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => { timer.cancelled = true; });
  let aborted = false;
  try {
    const pending = geocodeAddress(address, { fetchImpl: async (_, { signal }) => {
      signal.addEventListener("abort", () => { aborted = true; });
      return new Promise(() => {});
    } });
    now = 15_000;
    for (const timer of timers) if (!timer.cancelled && timer.deadline <= now) timer.callback();
    await new Promise((resolve) => setImmediate(resolve));
    now = 35_000;
    for (const timer of timers) if (!timer.cancelled && timer.deadline <= now) timer.callback();
    await assert.rejects(pending, { kind: "timeout" });
    assert.equal(aborted, true);
    const again = await geocodeAddress(address, { fetchImpl: async () => response({ results: [found] }) });
    assert.equal(again[0].eligible, true);
  } finally {
    if (previous === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = previous;
  }
});
