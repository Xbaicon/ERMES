const captureInterval = 30_000;
const pollInterval = 5_000;
const locationTimeout = 15_000;
const requestTimeout = 10_000;

const positionMessages = {
  denied: "Permissão de localização negada ou revogada. Você pode alterá-la nas configurações do navegador.",
  unavailable: "O navegador não conseguiu obter a localização. Uma nova tentativa será feita automaticamente.",
  timeout: "A localização demorou a responder. Uma nova tentativa será feita automaticamente.",
  unsupported: "A localização do navegador requer um contexto seguro e suporte à geolocalização.",
  prompt: "Autorize a localização para compartilhar sua posição durante o deslocamento.",
  capturing: "Buscando a localização…",
  sending: "Enviando a posição…",
  sent: "Posição enviada.",
  rejected: "A posição não foi aceita. O período será consultado antes de nova tentativa.",
  coordination: "A captura coordenada não está disponível neste navegador.",
};

function accessRevoked(error) {
  return [401, 403, 404].includes(error.status);
}

export function createDeliveryTracking({
  role, userId, api, view, geolocation, permissions,
  clock = globalThis, now = Date.now, suspended = false,
  locks = globalThis.navigator?.locks,
}) {
  let deliveryId = null;
  let scope = null;
  let disposed = false;
  let mayPrompt = false;
  let denied = false;
  let permission = null;
  let pendingLocation = null;

  async function request(active, path, options) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    active.signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, requestTimeout);
    try {
      return await api(path, { cache: "no-store", signal: controller.signal, ...options });
    } finally {
      clearTimeout(timeout);
      active.signal.removeEventListener("abort", abort);
    }
  }

  function stopPeriod(active) {
    active.period?.abort.abort();
    active.period = null;
  }

  function captureIfDue(active, period) {
    if (!period.leader || period.capturing || now() < period.nextCapture) return;
    period.capturing = true;
    void capture(active, period).finally(() => { period.capturing = false; });
  }

  function yieldCapture(period) {
    period.nextClaim = now() + captureInterval;
    period.releaseLeadership?.();
  }

  async function claimPeriod(active, period) {
    if (!locks?.request) return view.feedback(positionMessages.coordination);
    period.claiming = true;
    try {
      await locks.request(`ermes:tracking:${userId}:${active.id}:${period.id}`,
        { ifAvailable: true }, async (lock) => {
          if (!lock || period.abort.signal.aborted || active !== scope) return;
          period.leader = true;
          captureIfDue(active, period);
          await new Promise((resolve) => {
            period.releaseLeadership = resolve;
            if (period.abort.signal.aborted) resolve();
            else period.abort.signal.addEventListener("abort", resolve, { once: true });
          });
          period.releaseLeadership = null;
          period.leader = false;
        });
    } catch {
      if (!period.abort.signal.aborted) view.feedback(positionMessages.coordination);
    } finally {
      period.claiming = false;
    }
  }

  function stop() {
    if (scope) {
      clock.clearTimeout(scope.timer);
      stopPeriod(scope);
      scope.abort.abort();
      scope = null;
    }
    view.clear();
  }

  function revoke() {
    deliveryId = null;
    mayPrompt = false;
    stop();
    view.notice("Acompanhamento geográfico indisponível para esta sessão ou Entrega.");
  }

  function locate(signal) {
    let watchId;
    let timer;
    let cancel;
    pendingLocation = new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      watchId = geolocation.watchPosition(resolve, reject,
        { enableHighAccuracy: true, maximumAge: 0, timeout: locationTimeout });
      // Browsers can defer their own timeout while awaiting permission or visibility.
      timer = clock.setTimeout(() => reject({ code: 3 }), locationTimeout);
    }).finally(() => {
      clock.clearTimeout(timer);
      if (watchId !== undefined) geolocation.clearWatch(watchId);
      signal.removeEventListener("abort", cancel);
      pendingLocation = null;
    });
    return pendingLocation;
  }

  function permissionChanged() {
    if (disposed) return;
    denied = permission.state === "denied";
    if (permission.state !== "granted") {
      mayPrompt = false;
      // Also cancel an outstanding POST when permission is withdrawn.
      if (scope?.period) restart();
    } else if (scope?.period && !scope.period.capturing) {
      restart();
    }
  }

  async function observePermission() {
    const result = await permissions?.query({ name: "geolocation" }).catch(() => null);
    if (disposed || !result) return;
    permission = result;
    denied = result.state === "denied";
    result.addEventListener("change", permissionChanged);
  }

  async function capture(active, period) {
    if (!geolocation) {
      view.feedback(positionMessages.unsupported);
      return yieldCapture(period);
    }
    await permissionReady;
    if (period.abort.signal.aborted || pendingLocation) return;
    if (denied) {
      view.feedback(positionMessages.denied, permission?.state !== "denied");
      return yieldCapture(period);
    }
    if (permission?.state === "prompt" && !mayPrompt) {
      view.feedback(positionMessages.prompt, true);
      return yieldCapture(period);
    }
    mayPrompt = false;
    period.nextCapture = now() + captureInterval;
    let position;
    try {
      view.feedback(positionMessages.capturing);
      position = await locate(period.abort.signal);
    } catch (error) {
      if (period.abort.signal.aborted) return;
      denied = error.code === 1;
      view.feedback(positionMessages[denied ? "denied" : error.code === 3 ? "timeout" : "unavailable"],
        denied && permission?.state !== "denied");
      yieldCapture(period);
      return;
    }
    if (period.abort.signal.aborted) return;
    const { latitude, longitude, accuracy } = position.coords;
    if (!Number.isFinite(position.timestamp) || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return view.feedback(positionMessages.unavailable);
    }
    const body = { latitude, longitude, capturedAt: new Date(position.timestamp).toISOString() };
    if (Number.isFinite(accuracy) && accuracy >= 0) body.accuracyMeters = accuracy;
    try {
      view.feedback(positionMessages.sending);
      await request(period.abort, `/api/courier/deliveries/${active.id}/positions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-ERMES-Tracking-Period": String(period.id) },
        body: JSON.stringify(body),
      });
      if (!period.abort.signal.aborted) view.feedback(positionMessages.sent);
    } catch (error) {
      if (period.abort.signal.aborted) return;
      if (accessRevoked(error)) {
        revoke();
      } else if ([400, 409].includes(error.status)) {
        view.feedback(positionMessages.rejected);
      } else {
        view.feedback("Envio da posição indisponível. Uma nova captura será tentada automaticamente.");
      }
      yieldCapture(period);
    }
  }

  function updateCourier(active, tracking) {
    const { activePeriodId } = tracking;
    view.courier(tracking.state);
    if (active.period?.id !== activePeriodId) {
      stopPeriod(active);
      if (Number.isSafeInteger(activePeriodId) && activePeriodId > 0) {
        active.period = { id: activePeriodId, abort: new AbortController(), nextCapture: 0,
          nextClaim: 0, capturing: false, claiming: false, leader: false };
      }
    }
    const period = active.period;
    if (period && !period.leader && !period.claiming && now() >= period.nextClaim) void claimPeriod(active, period);
    if (period) captureIfDue(active, period);
  }

  async function poll(active) {
    try {
      if (!active.validated) {
        const { user } = await request(active.abort, "/api/auth/me");
        if (active !== scope) return;
        if (user?.id !== userId || user?.role !== role) return revoke();
        active.validated = true;
      }
      const endpoint = role === "courier" ? "tracking-state" : "tracking";
      const { tracking } = await request(active.abort, `/api/${role}/deliveries/${active.id}/${endpoint}`);
      if (active !== scope) return;
      if (role === "courier") updateCourier(active, tracking);
      else view.participant(tracking);
    } catch (error) {
      if (active !== scope) return;
      if (accessRevoked(error)) return revoke();
      stopPeriod(active);
      active.validated = false;
      view.notice("Consulta de rastreamento indisponível. Tentando reconectar.");
    } finally {
      if (active === scope) active.timer = clock.setTimeout(() => poll(active), pollInterval);
    }
  }

  function restart() {
    stop();
    if (disposed || suspended || deliveryId === null) return;
    scope = { id: deliveryId, abort: new AbortController() };
    view.notice("Consultando o rastreamento…");
    void poll(scope);
  }

  const permissionReady = role === "courier" ? observePermission() : Promise.resolve();
  return {
    select(id, { accepted = false } = {}) {
      if (disposed || (id !== null && id === deliveryId && !accepted)) return;
      mayPrompt = accepted;
      deliveryId = id;
      restart();
    },
    enableLocation() {
      if (disposed || suspended || deliveryId === null) return;
      mayPrompt = true;
      // A denied browser without the Permissions API can only be retried by user action.
      denied = permission?.state === "denied";
      restart();
    },
    suspend({ offline = false } = {}) {
      suspended = true;
      stop();
      if (!disposed && offline && deliveryId !== null) view.notice("Sem conexão. O rastreamento será consultado ao reconectar.");
    },
    resume() {
      if (!suspended) return;
      suspended = false;
      restart();
    },
    dispose() {
      disposed = true;
      permission?.removeEventListener("change", permissionChanged);
      stop();
      deliveryId = null;
    },
  };
}
