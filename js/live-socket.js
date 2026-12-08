const SILENCE_MS = 40000;
const CONNECT_MS = 10000;
const MAX_RETRY_MS = 15000;

export function connectLiveChats(initialWatch, onSnapshot, onSignInRequired) {
  let watch = initialWatch || '';
  let socket;
  let retryTimer;
  let deadline;
  let expiresAt = 0;
  let retryMs = 500;
  let suspended = false;
  let receivedSnapshot = false;
  let fallbackPending = false;
  let fallbackUnavailable = false;

  function disconnect() {
    clearTimeout(retryTimer);
    clearTimeout(deadline);
    retryTimer = undefined;
    const previous = socket;
    socket = undefined;
    receivedSnapshot = false;
    previous?.close();
  }

  function retry() {
    if (suspended || !navigator.onLine || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, retryMs);
    retryMs = Math.min(MAX_RETRY_MS, retryMs * 2);
  }

  function expireAfter(ms) {
    clearTimeout(deadline);
    expiresAt = Date.now() + ms;
    deadline = setTimeout(() => { disconnect(); retry(); }, ms);
  }

  function connect() {
    if (socket || suspended || !navigator.onLine) return;
    const url = new URL('/api/live-chats', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (watch) url.searchParams.set('watch', watch);
    const openingWatch = watch;
    const current = new WebSocket(url);
    socket = current;
    expireAfter(CONNECT_MS);
    let firstSnapshot = true;
    current.addEventListener('open', () => {
      if (socket !== current) return;
      if (watch !== openingWatch) current.send(JSON.stringify({ watch }));
    });
    current.addEventListener('message', ({ data }) => {
      if (socket !== current) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (message?.heartbeat !== true && !Array.isArray(message?.runs)) return;
      expireAfter(SILENCE_MS);
      if (message.watch !== watch || !Array.isArray(message.runs)) return;
      retryMs = 500;
      receivedSnapshot = true;
      onSnapshot(message, firstSnapshot);
      firstSnapshot = false;
    });
    current.addEventListener('close', ({ code }) => {
      if (socket !== current) return;
      disconnect();
      if (code === 4401) onSignInRequired();
      else retry();
    });
  }

  function reconnectIfNeeded() {
    if (!navigator.onLine || suspended) return;
    if (socket && Date.now() < expiresAt) return;
    disconnect();
    connect();
  }

  async function pullWhileDisconnected() {
    if (receivedSnapshot || fallbackPending || fallbackUnavailable || suspended || document.hidden || !navigator.onLine) return;
    const currentWatch = watch;
    fallbackPending = true;
    try {
      const response = await fetch('/api/live-chats/status?watch=' + encodeURIComponent(currentWatch), { cache: 'no-store' });
      if (response.status === 401) { onSignInRequired(); return; }
      if (response.status === 404) fallbackUnavailable = true;
      if (!response.ok) return;
      const snapshot = await response.json();
      if (!receivedSnapshot && !suspended && watch === currentWatch) onSnapshot(snapshot, false);
    } catch { /* WebSocket or the next poll can still reconnect */ }
    finally { fallbackPending = false; }
  }

  setInterval(() => void pullWhileDisconnected(), 900);
  addEventListener('offline', disconnect);
  addEventListener('online', () => {
    disconnect();
    retryMs = 500;
    connect();
  });
  addEventListener('pagehide', () => { suspended = true; disconnect(); });
  addEventListener('pageshow', () => { suspended = false; reconnectIfNeeded(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) reconnectIfNeeded();
  });
  connect();

  return (id) => {
    const next = id || '';
    if (next === watch) return;
    watch = next;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ watch }));
  };
}
