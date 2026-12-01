import { normalizeAddress } from "./address.js";

export class FreightServiceError extends Error {
  constructor(message, statusCode = 503) {
    super(message);
    this.statusCode = statusCode;
  }
}
const providerError = (message, statusCode) => new FreightServiceError(message, statusCode);
const inflight = new Map();
const quotas = new Map();
let pending = 0;

export function normalizePostalCode(value) {
  if (typeof value !== "string" || !/^[0-9]{5}-?[0-9]{3}$/.test(value.trim())) {
    throw providerError("Informe um CEP com oito dígitos.", 400);
  }
  return value.replace(/\D/g, "");
}

export function limitExternalUse(scope, identity = "public") {
  const now = Date.now();
  // Entries are inserted in expiry order and are never refreshed in place.
  for (const [entry, window] of quotas) {
    if (now < window.started + 60_000) break;
    quotas.delete(entry);
  }
  const key = JSON.stringify([scope, identity]);
  const record = quotas.get(key);
  const limit = scope === "postal-global" ? 120 : ["public", "postal"].includes(scope) ? 8 : 30;
  if ((!record && quotas.size >= 5000) || (record && record.count >= limit)) {
    throw providerError("Muitas consultas. Aguarde um minuto.", 429);
  }
  if (record) record.count++;
  else quotas.set(key, { started: now, count: 1 });
}

async function remoteJson(url, { key, timeout = 6500, unavailable = "Serviço de localização indisponível.", fetchImpl = globalThis.fetch } = {}) {
  if (inflight.has(key)) return inflight.get(key);
  if (pending >= 6) throw providerError("Serviço de localização ocupado. Tente novamente.", 503);
  pending++;
  const promise = (async () => {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeout), headers: { Accept: "application/json" }, cache: "no-store" });
      if (response.status === 429) throw providerError("O serviço de localização atingiu o limite de consultas.", 503);
      if (!response.ok) throw providerError(unavailable);
      return await response.json();
    } catch (error) {
      if (error instanceof FreightServiceError) throw error;
      throw providerError(unavailable);
    } finally { pending--; inflight.delete(key); }
  })();
  inflight.set(key, promise);
  return promise;
}

const postalCache = new Map();

export async function lookupPostalCode(value, options = {}) {
  const postalCode = normalizePostalCode(value);
  limitExternalUse("postal", options.identity);
  const cached = postalCache.get(postalCode);
  if (cached && cached.until > Date.now()) return { ...cached.address };
  if (!inflight.has(`cep:${postalCode}`)) limitExternalUse("postal-global", "all");
  const data = await remoteJson(`https://viacep.com.br/ws/${postalCode}/json/`, { key: `cep:${postalCode}`, unavailable: "Consulta de CEP indisponível. Preencha o endereço manualmente.", ...options });
  if (data?.erro) throw providerError("CEP não encontrado. Confira o endereço manualmente.", 404);
  if (!data || typeof data !== "object" || typeof data.cep !== "string"
    || data.cep.replace(/\D/g, "") !== postalCode) {
    throw providerError("Resposta cadastral inválida.");
  }
  const field = (key) => typeof data[key] === "string" ? data[key].trim() : "";
  const address = { postalCode, street: field("logradouro"), neighborhood: field("bairro"), city: field("localidade"), state: field("uf") };
  if (postalCache.size >= 256) postalCache.delete(postalCache.keys().next().value);
  postalCache.set(postalCode, { until: Date.now() + 300_000, address });
  return { ...address };
}

export function geoapifyAvailable() { return Boolean(process.env.GEOAPIFY_API_KEY?.trim()); }

function geoapifyUrl(path, params) {
  if (!geoapifyAvailable()) throw providerError("O serviço de cálculo de frete está indisponível.");
  const url = new URL(`https://api.geoapify.com/v1/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  url.searchParams.set("apiKey", process.env.GEOAPIFY_API_KEY);
  return url;
}

const canonical = (value) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/\b(av\.?|avenida)\b/g, "avenida").replace(/\b(r\.?|rua)\b/g, "rua")
  .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
const same = (left, right) => Boolean(left && right) && canonical(left) === canonical(right);
const coordinates = (value) => Number.isFinite(value?.lat) && Number.isFinite(value?.lon)
  && Math.abs(value.lat) <= 90 && Math.abs(value.lon) <= 180;

const brazilianStates = {
  AC: "Acre", AL: "Alagoas", AP: "Amapá", AM: "Amazonas", BA: "Bahia", CE: "Ceará",
  DF: "Distrito Federal", ES: "Espírito Santo", GO: "Goiás", MA: "Maranhão", MT: "Mato Grosso",
  MS: "Mato Grosso do Sul", MG: "Minas Gerais", PA: "Pará", PB: "Paraíba", PR: "Paraná",
  PE: "Pernambuco", PI: "Piauí", RJ: "Rio de Janeiro", RN: "Rio Grande do Norte",
  RS: "Rio Grande do Sul", RO: "Rondônia", RR: "Roraima", SC: "Santa Catarina", SP: "São Paulo",
  SE: "Sergipe", TO: "Tocantins",
};
const stateNames = new Map(Object.entries(brazilianStates).flatMap(([code, name]) =>
  [[canonical(code), code], [canonical(name), code]]));

export function normalizeBrazilianState(code, name) {
  const values = [code, name].filter((value) => value !== undefined && value !== null && !(typeof value === "string" && !value.trim()));
  const recognized = values.map((value) => typeof value === "string" ? stateNames.get(canonical(value)) : undefined);
  return recognized.length && recognized.every((value) => value && value === recognized[0]) ? recognized[0] : null;
}

export function assessHouseNumber(expected, found) {
  if (found === undefined || found === null || (typeof found === "string" && !found.trim())) return "unknown";
  const normalize = (value) => {
    const text = String(value).normalize("NFC").trim().toLocaleUpperCase("pt-BR").replace(/\s+/g, " ");
    // Only a simple numeric identifier with an optional letter gets a compact representation.
    const simple = text.match(/^(\d+)\s*([A-Z]?)$/);
    return simple ? simple[1].replace(/^0+(?=\d)/, "") + simple[2] : text;
  };
  return normalize(expected) === normalize(found) ? "matching" : "contradictory";
}

// Limits bound the scope of a correction. Street identity and reverse evidence remain mandatory.
function adjustmentReference(result) {
  const rank = result.rank;
  if (!validConfidence(rank?.confidence) || rank.confidence < 0.8
    || ["confidence_city_level", "confidence_street_level"].some((key) =>
      key in rank && (!validConfidence(rank[key]) || rank[key] < 0.8))) return null;
  const building = ["building", "amenity"].includes(result.result_type);
  if (building && "confidence_building_level" in rank
    && (!validConfidence(rank.confidence_building_level) || rank.confidence_building_level < 0.8)) return null;
  const box = result.bbox;
  if (!building && (result.result_type !== "street" || !box)) return null;
  if (box && (!coordinates({ lat: box.lat1, lon: box.lon1 }) || !coordinates({ lat: box.lat2, lon: box.lon2 })
    || box.lat1 >= box.lat2 || box.lon1 >= box.lon2
    || result.lat < box.lat1 || result.lat > box.lat2 || result.lon < box.lon1 || result.lon > box.lon2
    || distanceMeters({ latitude: box.lat1, longitude: box.lon1 }, { latitude: box.lat2, longitude: box.lon2 }) > 500)) return null;
  return { latitude: result.lat, longitude: result.lon, source: result.result_type,
    maxDisplacementMeters: building ? 100 : 150, bounds: box ? { ...box } : null };
}

export function isUsableFreightLocation(location) {
  return Boolean(location && coordinates({ lat: location.latitude, lon: location.longitude })
    && (location.confirmationMethod !== "manual_reverse" || location.validationVersion === 2));
}

function streetEvidence(address, result) {
  const neighborhood = result.suburb || result.district;
  const postcode = typeof result.postcode === "string" ? result.postcode.replace(/\D/g, "") : "";
  return coordinates(result)
    && ["street", "building", "amenity"].includes(result.result_type)
    && same(address.street, result.street) && same(address.city, result.city)
    && same(address.state, normalizeBrazilianState(result.state_code, result.state)) && same("br", result.country_code)
    && (!neighborhood || same(address.neighborhood, neighborhood))
    && (same(address.postalCode, postcode) || same(address.neighborhood, neighborhood));
}

const validConfidence = (value) => Number.isFinite(value) && value > 0 && value <= 1;

export function assessGeocoding(address, result) {
  const mismatch = [];
  const unverified = [];
  const numberMatch = assessHouseNumber(address.number, result.housenumber);
  for (const [input, found, label] of [
    [address.postalCode, result.postcode?.replace?.(/\D/g, ""), "CEP"],
    [address.street, result.street, "logradouro"],
    [address.city, result.city, "município"], [address.state, normalizeBrazilianState(result.state_code, result.state), "UF"],
    ["br", result.country_code, "país"],
  ]) if (!same(input, found)) mismatch.push(label);
  if (numberMatch !== "matching") mismatch.push("número");
  const neighborhood = result.suburb || result.district;
  if (address.neighborhood && !neighborhood) unverified.push("bairro");
  else if (address.neighborhood && !same(address.neighborhood, neighborhood)) mismatch.push("bairro");
  if (!coordinates(result)) mismatch.push("coordenadas");
  if (!["building", "amenity"].includes(result.result_type)) mismatch.push("precisão residencial");
  const rank = result.rank;
  if (!validConfidence(rank?.confidence) || !["full_match", "match_by_building"].includes(rank?.match_type)
    || ["confidence_city_level", "confidence_street_level", "confidence_building_level"]
      .some((key) => rank && key in rank && !validConfidence(rank[key]))) mismatch.push("precisão do ranking");
  const eligible = mismatch.length === 0;
  const reference = coordinates(result) ? adjustmentReference(result) : null;
  const approximate = numberMatch !== "contradictory" && reference && streetEvidence(address, result)
    && ["full_match", "match_by_building", "match_by_street"].includes(rank.match_type);
  if (!eligible && !reference) mismatch.push("referência espacial insuficiente");
  return { eligible, kind: eligible ? "precise" : approximate ? "approximate" : "incompatible", mismatch, unverified,
    numberMatch, adjustmentReference: approximate ? reference : null };
}

function distanceMeters(left, right) {
  const toRad = Math.PI / 180;
  const deltaLat = (left.latitude - right.latitude) * toRad;
  const deltaLon = (left.longitude - right.longitude) * toRad;
  const a = Math.sin(deltaLat / 2) ** 2 + Math.cos(left.latitude * toRad)
    * Math.cos(right.latitude * toRad) * Math.sin(deltaLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function equivalentLocation(left, right) {
  if (!coordinates({ lat: left.latitude, lon: left.longitude })
    || !coordinates({ lat: right.latitude, lon: right.longitude })
    || JSON.stringify(left.interpreted) !== JSON.stringify(right.interpreted)) return false;
  return distanceMeters(left, right) <= 30;
}

export async function geocodeAddress(rawAddress, options = {}) {
  const address = normalizeAddress(rawAddress);
  const streetQuery = { street: address.street, city: address.city, state: address.state,
    country: "Brazil", filter: "countrycode:br", lang: "pt", limit: 8, format: "json" };
  const search = async (params) => {
    const url = geoapifyUrl("geocode/search", params);
    const data = await remoteJson(url, { key: `geo:${JSON.stringify(params)}`, ...options });
    if (!Array.isArray(data?.results) || data.results.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
      throw providerError("Resposta de localização inválida. Tente novamente.");
    }
    return data.results.slice(0, 8);
  };
  const describe = (item) => {
    const assessment = assessGeocoding(address, item);
    const { eligible, kind, mismatch, unverified, numberMatch, adjustmentReference } = assessment;
    return { placeId: item.place_id ?? null, latitude: item.lat, longitude: item.lon,
      interpreted: { postalCode: item.postcode ?? null, street: item.street ?? null,
        number: item.housenumber ?? null, neighborhood: item.suburb || item.district || null,
        city: item.city ?? null, state: normalizeBrazilianState(item.state_code, item.state), country: item.country_code ?? null },
      resultType: item.result_type ?? null, confidence: item.rank?.confidence ?? null,
      matchType: item.rank?.match_type ?? null, eligible, kind, mismatch, unverified, numberMatch, adjustmentReference, provider: "geoapify",
      confirmationMethod: eligible ? "provider_visual" : null };
  };
  const candidates = (await search({ ...streetQuery, housenumber: address.number, postcode: address.postalCode })).map(describe);
  if (!candidates.some(({ kind }) => kind !== "incompatible")) {
    const fallback = (await search(streetQuery)).map(describe);
    candidates.push(...fallback.filter(({ kind }) => kind !== "incompatible"));
  }
  const byQuality = candidates.sort((left, right) =>
    Number(right.eligible) - Number(left.eligible)
    || Number(right.kind === "approximate") - Number(left.kind === "approximate")
    || left.mismatch.length - right.mismatch.length
    || left.unverified.length - right.unverified.length
    || (right.confidence ?? 0) - (left.confidence ?? 0));
  return byQuality.filter((candidate, index) => !byQuality.slice(0, index)
    .some((earlier) => equivalentLocation(candidate, earlier)));
}

export async function verifyAdjustedLocation(address, initial, { latitude, longitude }, options = {}) {
  if (!coordinates({ lat: latitude, lon: longitude })) throw providerError("Coordenadas inválidas.", 400);
  const reference = initial.adjustmentReference;
  if (!reference || distanceMeters({ latitude, longitude }, reference) > reference.maxDisplacementMeters) {
    throw providerError("O ponto está fora da área da referência validada. Confira o endereço e consulte novamente.", 422);
  }
  if (reference.bounds) {
    const box = reference.bounds;
    const nearest = { latitude: Math.max(box.lat1, Math.min(box.lat2, latitude)),
      longitude: Math.max(box.lon1, Math.min(box.lon2, longitude)) };
    if (distanceMeters({ latitude, longitude }, nearest) > 40) {
      throw providerError("O ponto está fora do trecho de logradouro identificado. Ajuste o marcador ou corrija o endereço.", 422);
    }
  }
  const url = geoapifyUrl("geocode/reverse", { lat: latitude, lon: longitude, lang: "pt", limit: 1, format: "json" });
  const { results } = await remoteJson(url, { key: `reverse:${latitude},${longitude}`, ...options }) ?? {};
  const feature = results?.[0];
  if (!Array.isArray(results)) throw providerError("Resposta de verificação do ponto inválida.");
  const numberMatch = assessHouseNumber(address.number, feature?.housenumber);
  if (numberMatch === "contradictory") {
    throw providerError("O número encontrado no ponto é diferente do número cadastrado. Ajuste a localização ou corrija o endereço.", 422);
  }
  // Nearest feature proximity limits snapping to a remote address. It cannot prove street identity.
  if (!feature || !streetEvidence(address, feature)
    || (feature.rank && Object.hasOwn(feature.rank, "confidence") && !validConfidence(feature.rank.confidence))
    || distanceMeters({ latitude, longitude }, { latitude: feature.lat, longitude: feature.lon }) > 75) {
    throw providerError("O ponto não pôde ser associado ao logradouro e à região informados. Ajuste o marcador ou confira o endereço.", 422);
  }
  return { ...initial, latitude, longitude, eligible: true, confirmationMethod: "manual_reverse", validationVersion: 2, numberMatch,
    suggestedPoint: { latitude: initial.latitude, longitude: initial.longitude },
    reverseEvidence: { placeId: feature.place_id ?? null, street: feature.street, city: feature.city,
      state: normalizeBrazilianState(feature.state_code, feature.state), country: feature.country_code, postalCode: feature.postcode ?? null,
      neighborhood: feature.suburb || feature.district || null, number: feature.housenumber ?? null,
      latitude: feature.lat, longitude: feature.lon, resultType: feature.result_type } };
}

export async function motorcycleRoute(origin, destination, options = {}) {
  if (![origin, destination].every((point) => Number.isFinite(point?.latitude)
    && Number.isFinite(point?.longitude) && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180)) {
    throw providerError("Localização confirmada inválida.", 400);
  }
  const waypoints = `${origin.latitude},${origin.longitude}|${destination.latitude},${destination.longitude}`;
  const url = geoapifyUrl("routing", { waypoints, mode: "motorcycle", units: "metric", format: "json" });
  const data = await remoteJson(url, { key: `route:${waypoints}`, unavailable: "Não foi possível calcular o frete. Tente novamente mais tarde.", ...options });
  if (!Array.isArray(data?.results)) throw providerError("Resposta de rota inválida. Tente novamente.");
  const result = data.results[0];
  const distanceUnits = typeof result?.distance_units === "string"
    ? result.distance_units.trim().toLowerCase() : null;
  if (!result || !["meters", "m"].includes(distanceUnits)
    || typeof result.distance !== "number" || !Number.isFinite(result.distance) || result.distance < 0
    || typeof result.time !== "number" || !Number.isFinite(result.time) || result.time < 0) {
    throw providerError("Não foi encontrada rota válida por motocicleta.", 422);
  }
  return { distanceMeters: result.distance, durationSeconds: result.time };
}
