// Session notices contain no cookie, token, user data or geographic coordinates.
const storageKey = "ermes:session-change";

export function createSessionEvents({ browser = window, Channel = browser.BroadcastChannel, onRestore } = {}) {
  let storage;
  const seen = new Set();
  try {
    storage = browser.localStorage;
    seen.add(storage.getItem(storageKey));
  } catch {
    storage = undefined; // Private browsing may disable storage.
  }
  let channel;
  const listeners = new Set();
  const receive = (value) => {
    if (typeof value !== "string" || !value || seen.has(value)) return;
    seen.add(value);
    const kind = value.split(":", 1)[0];
    for (const listener of listeners) listener(kind);
    return true;
  };
  const onStorage = (event) => {
    if (event.key === storageKey) receive(event.newValue);
  };
  const onMessage = (event) => receive(event.data);
  const openChannel = () => {
    try {
      if (Channel && !channel) {
        channel = new Channel(storageKey);
        channel.addEventListener("message", onMessage);
      }
    } catch { /* Storage events remain available. */ }
  };
  const closeChannel = () => {
    channel?.removeEventListener("message", onMessage);
    channel?.close();
    channel = undefined;
  };
  const onPageShow = (event) => {
    openChannel();
    let received = false;
    try { received = receive(storage?.getItem(storageKey)); } catch { /* Channel still works. */ }
    if (event.persisted && !received) onRestore?.();
  };
  browser.addEventListener("storage", onStorage);
  browser.addEventListener("pageshow", onPageShow);
  // A notice sent to an open channel can evict a cached page from browser history.
  if (onRestore && storage) browser.addEventListener("pagehide", closeChannel);
  openChannel();
  return {
    announce(kind = "change") {
      const value = `${kind}:${Date.now()}:${Math.random()}`;
      seen.add(value);
      try { storage?.setItem(storageKey, value); } catch { /* Channel still works. */ }
      channel?.postMessage(value);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      browser.removeEventListener("storage", onStorage);
      browser.removeEventListener("pageshow", onPageShow);
      browser.removeEventListener("pagehide", closeChannel);
      closeChannel();
      listeners.clear();
    },
  };
}
