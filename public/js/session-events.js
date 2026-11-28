// Session notices contain no cookie, token, user data or geographic coordinates.
const storageKey = "ermes:session-change";

export function createSessionEvents({ browser = window, Channel = browser.BroadcastChannel } = {}) {
  let storage;
  let seen;
  try {
    storage = browser.localStorage;
    seen = storage.getItem(storageKey);
  } catch { /* Private browsing may disable storage. */ }
  let channel;
  try { if (Channel) channel = new Channel(storageKey); } catch { /* Storage events remain available. */ }
  const listeners = new Set();
  const receive = (value) => {
    if (!value || value === seen) return;
    seen = value;
    for (const listener of listeners) listener();
  };
  const onStorage = (event) => {
    if (event.key === storageKey) receive(event.newValue);
  };
  const onPageShow = () => {
    try { receive(storage?.getItem(storageKey)); } catch { /* Channel still works. */ }
  };
  const onMessage = (event) => receive(event.data);
  browser.addEventListener("storage", onStorage);
  browser.addEventListener("pageshow", onPageShow);
  channel?.addEventListener("message", onMessage);
  return {
    announce() {
      const value = `${Date.now()}:${Math.random()}`;
      seen = value;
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
      channel?.removeEventListener("message", onMessage);
      channel?.close();
      listeners.clear();
    },
  };
}
