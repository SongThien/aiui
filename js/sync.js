/* Cross-tab turn sync.
   A turn runs in exactly one tab, but every other tab of the same browser
   mirrors its progress over a BroadcastChannel: the chat then reads the same
   whether the user is looking at the tab that asked, or switched to another
   one. Messages are plain JSON-able objects (see chat.js) and the channel
   never echoes back to the tab that posted, so no tab needs to filter its own
   events by hand. */
import { serverMode } from './server-api.js';

const NAME = 'aiui.turns';
const supported = typeof BroadcastChannel === 'function';
const bc = supported ? new BroadcastChannel(NAME) : null;
const tab = Math.random().toString(36).slice(2);
const handlers = new Set();

/* Post one event to the other tabs. Serialising here keeps a stray non-clonable
   value (a DOM node in a tool result, say) from throwing inside postMessage. */
function post(type, data) {
  if (!bc) return;
  const workspace = serverMode();
  const payload = workspace && type !== 'turn-progress'
    ? { chatId: data.chatId, msgId: data.msg?.id } : data;
  try { bc.postMessage({ type, from: tab, at: Date.now(), workspace, ...payload }); }
  catch { /* not clonable — the turn still runs locally */ }
}

/* Subscribe to events from other tabs. Returns an unsubscribe function. */
function onSync(fn) {
  handlers.add(fn);
  return () => handlers.delete(fn);
}

if (bc) {
  bc.onmessage = (e) => {
    const msg = e.data;
    if (!msg || !msg.type || msg.from === tab || !!msg.workspace !== serverMode()) return;
    for (const fn of [...handlers]) {
      try { fn(msg); } catch (err) { console.warn('turn sync handler failed', err); }
    }
  };
}

export { onSync, post, supported as syncSupported };
