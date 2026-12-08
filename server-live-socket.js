const { WebSocketServer, WebSocket } = require('ws');
const { validId } = require('./server-workspace');

function attachLiveSocket(server, workspace, liveChats) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, closeTimeout: 5000 });
  const path = '/api/live-chats';
  const clients = new Map();
  let pending;

  function authenticated(client, req) {
    if (workspace.authenticated(req)) return true;
    client.close(4401, 'Sign in required');
    return false;
  }

  function send(client, message) {
    if (client.readyState !== WebSocket.OPEN) return false;
    if (client.bufferedAmount > 1024 * 1024) {
      client.terminate();
      return false;
    }
    client.send(message);
    return true;
  }

  function snapshot(client, state, runs, indexKey) {
    if (client.readyState !== WebSocket.OPEN || !authenticated(client, state.req)) return;
    const watched = liveChats.active.get(state.watch);
    const key = JSON.stringify([indexKey, state.watch, watched?.version]);
    if (key === state.lastSnapshot) return;
    const payload = watched
      ? runs.map((run) => run.chatId === watched.chatId ? liveChats.snapshot(watched) : run)
      : runs;
    if (send(client, JSON.stringify({ watch: state.watch, runs: payload }))) state.lastSnapshot = key;
  }

  function runIndex() {
    return [...liveChats.active.values()].map(({ chatId, id, managed }) => ({ chatId, id, managed }));
  }

  server.on('upgrade', (req, socket, head) => {
    const reject = (status) => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { return reject('400 Bad Request'); }
    if (workspace.local || url.pathname !== path) return reject('404 Not Found');
    try {
      if (!/^https?:\/\//.test(req.headers.origin || '')) return reject('403 Forbidden');
      workspace.requireSameOrigin(req);
    } catch { return reject('403 Forbidden'); }
    if (!workspace.authenticated(req)) return reject('401 Unauthorized');
    sockets.handleUpgrade(req, socket, head, (client) => {
      const watch = url.searchParams.get('watch');
      const state = { req, watch: validId(watch) ? watch : '', alive: true };
      clients.set(client, state);
      client.on('error', () => client.terminate());
      client.on('close', () => clients.delete(client));
      client.on('pong', () => { state.alive = true; });
      client.on('message', (data, binary) => {
        if (binary || !authenticated(client, req)) return;
        let message;
        try { message = JSON.parse(data.toString()); } catch { return; }
        if (message?.watch !== '' && !validId(message?.watch)) return;
        state.watch = message.watch;
        state.lastSnapshot = undefined;
        const runs = runIndex();
        snapshot(client, state, runs, JSON.stringify(runs));
      });
      const runs = runIndex();
      snapshot(client, state, runs, JSON.stringify(runs));
    });
  });

  const heartbeat = setInterval(() => {
    for (const [client, state] of clients) {
      if (!state.alive) { client.terminate(); continue; }
      if (client.readyState !== WebSocket.OPEN || !authenticated(client, state.req)) continue;
      state.alive = false;
      if (send(client, '{"heartbeat":true}')) client.ping();
    }
  }, 15000);
  heartbeat.unref();
  server.once('close', () => {
    clearInterval(heartbeat);
    clearTimeout(pending);
    for (const client of clients.keys()) client.terminate();
    sockets.close();
  });

  return () => {
    if (pending || !clients.size) return;
    pending = setTimeout(() => {
      pending = undefined;
      const runs = runIndex();
      const indexKey = JSON.stringify(runs);
      for (const [client, state] of clients) snapshot(client, state, runs, indexKey);
    }, 150);
    pending.unref();
  };
}

module.exports = { attachLiveSocket };
