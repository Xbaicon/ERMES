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

export function assessGeocoding(address, result) {
  const mismatch = [];
  const unverified = [];
  for (const [input, found, label] of [
    [address.postalCode, result.postcode?.replace?.(/\D/g, ""), "CEP"],
    [address.street, result.street, "logradouro"], [address.number, result.housenumber, "número"],
    [address.city, result.city, "município"], [address.state, result.state_code, "UF"],
    ["br", result.country_code, "país"],
  ]) if (!same(input, found)) mismatch.push(label);
  if (address.neighborhood && !result.suburb) unverified.push("bairro");
  else if (address.neighborhood && !same(address.neighborhood, result.suburb)) mismatch.push("bairro");
  if (!coordinates(result)) mismatch.push("coordenadas");
  if (!["building", "amenity"].includes(result.result_type)) mismatch.push("precisão residencial");
  const validConfidence = (value) => Number.isFinite(value) && value > 0 && value <= 1;
  const rank = result.rank;
  if (!validConfidence(rank?.confidence) || !["full_match", "match_by_building"].includes(rank?.match_type)
    || ["confidence_city_level", "confidence_street_level", "confidence_building_level"]
      .some((key) => rank && key in rank && !validConfidence(rank[key]))) mismatch.push("precisão do ranking");
  return { eligible: mismatch.length === 0, mismatch, unverified };
}

function equivalentLocation(left, right) {
  if (!coordinates({ lat: left.latitude, lon: left.longitude })
    || !coordinates({ lat: right.latitude, lon: right.longitude })
    || JSON.stringify(left.interpreted) !== JSON.stringify(right.interpreted)) return false;
  const toRad = Math.PI / 180;
  const deltaLat = (left.latitude - right.latitude) * toRad;
  const deltaLon = (left.longitude - right.longitude) * toRad;
  const a = Math.sin(deltaLat / 2) ** 2 + Math.cos(left.latitude * toRad)
    * Math.cos(right.latitude * toRad) * Math.sin(deltaLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a))) <= 30;
}

export async function geocodeAddress(rawAddress, options = {}) {
  const address = normalizeAddress(rawAddress);
  const url = geoapifyUrl("geocode/search", {
    street: address.street, housenumber: address.number, postcode: address.postalCode,
    city: address.city, state: address.state, country: "Brazil", filter: "countrycode:br", lang: "pt", limit: 8, format: "json",
  });
  const data = await remoteJson(url, { key: `geo:${JSON.stringify(address)}`, ...options });
  if (!Array.isArray(data?.results) || data.results.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    throw providerError("Resposta de localização inválida. Tente novamente.");
  }
  const results = data.results;
  const candidates = results.slice(0, 8).map((item) => {
    const { eligible, mismatch, unverified } = assessGeocoding(address, item);
    return { placeId: item.place_id ?? null, latitude: item.lat, longitude: item.lon,
      interpreted: { postalCode: item.postcode ?? null, street: item.street ?? null,
        number: item.housenumber ?? null, neighborhood: item.suburb ?? null,
        city: item.city ?? null, state: item.state_code ?? null, country: item.country_code ?? null },
      resultType: item.result_type ?? null, confidence: item.rank?.confidence ?? null,
      matchType: item.rank?.match_type ?? null, eligible, mismatch, unverified };
  });
  const byQuality = [...candidates].sort((left, right) =>
    Number(right.eligible) - Number(left.eligible)
    || left.mismatch.length - right.mismatch.length
    || left.unverified.length - right.unverified.length
    || (right.confidence ?? 0) - (left.confidence ?? 0));
  return byQuality.filter((candidate, index) => !byQuality.slice(0, index)
    .some((earlier) => equivalentLocation(candidate, earlier)));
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
