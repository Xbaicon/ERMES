import assert from "node:assert/strict";
import test from "node:test";
import { calculateFreightFromRoute, DEFAULT_FREIGHT_CONFIG } from "../src/freight.js";
import { assessGeocoding, geocodeAddress, limitExternalUse, lookupPostalCode,
  motorcycleRoute, normalizePostalCode } from "../src/freight-providers.js";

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
