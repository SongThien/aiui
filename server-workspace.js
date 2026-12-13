const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash, createHmac, timingSafeEqual } = require('node:crypto');

const token = () => randomBytes(24).toString('hex');
const digest = (value) => createHash('sha256').update(value).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
const validId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value) && !/^(?:__proto__|constructor|prototype)$/.test(value);
const fail = (status, message) => Object.assign(new Error(message), { status });
const missing = (err) => err.code === 'ENOENT';

function withoutLegacyChatSettings(chat) {
  const { requestSettings, ...record } = chat;
  return record;
}

function files(root) {
  const dir = (group) => path.join(root, group);
  const file = (group, id) => {
    if (!validId(id)) throw fail(400, 'Invalid record id');
    return path.join(dir(group), id + '.json');
  };
  const warned = new Set();

  // Sync the actual bytes before publishing the new filename. A rename alone
  // can leave a zero-filled file after power loss (notably on Windows).
  function publish(target, bytes) {
    const temporary = target + '.' + token() + '.tmp';
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, target);
      // Node cannot open directory handles for fsync on Windows.
      if (process.platform !== 'win32') {
        let directory;
        try {
          directory = fs.openSync(path.dirname(target), 'r');
          fs.fsyncSync(directory);
        } catch (err) {
          if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EBADF'].includes(err.code)) throw err;
        } finally { if (directory != null) fs.closeSync(directory); }
      }
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  function load(target, group, id) {
    let bytes;
    try { bytes = fs.readFileSync(target); }
    catch (err) { if (missing(err)) return null; throw err; }
    try {
      const value = JSON.parse(bytes.toString('utf8'));
      if (group === 'chats' && (!value || typeof value.head !== 'string'
        || value.value?.id !== id || !Array.isArray(value.value.messages))) return { corrupt: true };
      if (group === 'sessions' && (!value || typeof value.username !== 'string'
        || !Number.isFinite(value.expiresAt))) return { corrupt: true };
      return { value, bytes };
    } catch (err) {
      if (err instanceof SyntaxError && ['chats', 'sessions'].includes(group)) return { corrupt: true };
      throw err;
    }
  }

  return {
    get(group, id) {
      const target = file(group, id);
      const saved = load(target, group, id);
      if (!saved?.corrupt) return saved?.value ?? null;
      const previous = group === 'chats' ? load(target + '.bak', group, id) : null;
      if (!warned.has(target)) {
        warned.add(target);
        console.warn(previous && !previous.corrupt
          ? 'A damaged chat was read from its last good backup.'
          : 'Skipped a damaged workspace ' + group + ' record; its original file was left in place.');
      }
      return previous?.value ?? null;
    },
    put(group, id, data) {
      const target = file(group, id);
      const bytes = JSON.stringify(data);
      fs.mkdirSync(dir(group), { recursive: true, mode: 0o700 });
      if (group === 'chats') {
        const previous = load(target, group, id);
        if (previous && !previous.corrupt) publish(target + '.bak', previous.bytes);
      }
      publish(target, bytes);
      warned.delete(target);
      return data;
    },
    delete(group, id) {
      const target = file(group, id);
      if (group === 'chats') fs.rmSync(target + '.bak', { force: true });
      fs.rmSync(target, { force: true });
      warned.delete(target);
    },
    ids(group) {
      try { return fs.readdirSync(dir(group)).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).filter(validId); }
      catch (err) { if (missing(err)) return []; throw err; }
    },
  };
}


function createWorkspace(dataDir, account) {
  const local = !account && process.env.AIUI_LEGACY_LOCAL === '1';
  const store = files(path.join(dataDir, 'workspace'));
  const configuredPassword = account?.password ?? process.env.AIUI_PASSWORD;
  const password = configuredPassword || (!local && token());
  const username = account?.username || process.env.AIUI_USERNAME || 'admin';
  const attempts = new Map();
  const sessionMs = 48 * 60 * 60 * 1000;
  const sessions = new Map((local ? [] : store.ids('sessions')).map((id) => [id, store.get('sessions', id)]).filter(([, record]) => record));
  const index = new Map(store.ids('chats').map((id) => [id, store.get('chats', id)?.head]).filter(([, head]) => head));
  const changed = (group, id, value) => {
    const record = store.put(group, id, { head: token(), value: group === 'chats' ? withoutLegacyChatSettings(value) : value });
    if (group === 'chats') index.set(id, record.head);
    return record;
  };
  const chatIndex = () => [...index].map(([id, head]) => ({ id, head }));

  function sessionKey(id) {
    if (!id) return null;
    // A configured password change invalidates its old cookie keys. Random
    // startup passwords only control login, so a restart preserves sessions.
    return configuredPassword ? createHmac('sha256', configuredPassword).update(id).digest('hex')
      : digest(id).toString('hex');
  }

  function session(req) {
    const id = /(?:^|;\s*)aiui_session=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    const key = sessionKey(id);
    const record = sessions.get(key);
    return { id, key, secure: record?.secure, valid: record?.username === username && record.expiresAt > Date.now() };
  }

  function revoke(key) {
    if (!sessions.has(key)) return;
    store.delete('sessions', key);
    sessions.delete(key);
  }

  function authenticated(req) {
    return local || session(req).valid;
  }

  function secureCookie(req) {
    return process.env.AIUI_SECURE_COOKIE === '1' || !!(req.socket.encrypted || req.headers.origin?.startsWith('https://'));
  }

  function cookie(value, maxAge, secure) {
    return 'aiui_session=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + (secure ? '; Secure' : '');
  }

  function requireSameOrigin(req) {
    if (req.headers['sec-fetch-site'] === 'cross-site') throw fail(403, 'Cross-site request rejected');
    const origin = req.headers.origin;
    if (origin && URL.canParse?.(origin) === false) throw fail(403, 'Invalid origin');
    if (origin && new URL(origin).host !== req.headers.host?.toLowerCase()) throw fail(403, 'Origin does not match this server');
  }

  function renew(req, res, id, key) {
    const secure = secureCookie(req) || sessions.get(key)?.secure === true;
    const record = { username, expiresAt: Date.now() + sessionMs, secure };
    store.put('sessions', key, record);
    sessions.set(key, record);
    res.setHeader('Set-Cookie', cookie(id, sessionMs / 1000, secure));
  }

  function checkPassword(value) {
    return typeof value === 'string' && value.length <= 4096 && same(value, password);
  }

  function signIn(req, res) {
    const id = token();
    renew(req, res, id, sessionKey(id));
  }

  function signOut(req) {
    revoke(session(req).key);
  }

  async function auth(req, res, action, read, send, alternate) {
    if (action === 'session' && req.method === 'GET') {
      if (local) return send(res, 200, { authenticated: true, local });
      const current = session(req);
      if (current.valid) renew(req, res, current.id, current.key);
      return send(res, 200, { authenticated: current.valid, local, ...(account && current.valid ? { guest: true } : {}) });
    }
    requireSameOrigin(req);
    if (req.method !== 'POST') throw fail(405, 'Method not allowed');
    if (action === 'touch') {
      const current = session(req);
      if (!current.valid) throw fail(401, 'Sign in required');
      renew(req, res, current.id, current.key);
      return send(res, 200, { ok: true });
    }
    if (action === 'logout') {
      const current = session(req);
      revoke(current.key);
      res.setHeader('Set-Cookie', cookie('', 0, secureCookie(req) || current.secure));
      return send(res, 200, { ok: true });
    }
    if (action !== 'login' || local) throw fail(404, 'Unknown auth route');
    const ip = req.socket.remoteAddress;
    const now = Date.now();
    const attempt = attempts.get(ip);
    if (attempt?.until > now && attempt.count >= 12) throw fail(429, 'Too many login attempts. Try again in a minute.');
    const body = await read(req, 8 * 1024);
    const useAlternate = alternate && body?.username === alternate.username;
    const target = useAlternate ? alternate : { username, checkPassword, signIn };
    if (typeof body?.username !== 'string' || body.username.length > 256
      || !same(body.username, target.username) || !target.checkPassword(body.password)) {
      attempts.set(ip, { count: (attempt?.until > now ? attempt.count : 0) + 1, until: attempt?.until > now ? attempt.until : now + 60000 });
      throw fail(401, 'Invalid username or password');
    }
    attempts.delete(ip);
    signOut(req);
    alternate?.signOut(req);
    target.signIn(req, res);
    return send(res, 200, { ok: true, ...(useAlternate || account ? { guest: true } : {}) });
  }

  function record(group, id) {
    const saved = store.get(group, id);
    if (!saved) return { head: null, value: null };
    if (group === 'chats' && saved.value) saved.value = withoutLegacyChatSettings(saved.value);
    return saved;
  }

  function checkHead(current, head) {
    if (current.head !== head) throw fail(409, 'Record changed on the server. Reload or merge the latest version.');
  }

  function chatDelta(id, body) {
    const current = record('chats', id);
    const { head, delta } = body;
    if (!delta || typeof delta !== 'object') throw fail(400, 'Missing chat delta');
    checkHead(current, head);
    if (delta.deleted === true) {
      store.delete('chats', id);
      index.delete(id);
      store.delete('canvas', id);
      const group = 'inspections/' + id;
      for (const key of store.ids(group)) store.delete(group, key);
      return { head: null };
    }
    const { meta, keep, messages } = delta;
    const previous = current.value?.messages || [];
    if (meta != null && (typeof meta !== 'object' || Array.isArray(meta))) throw fail(400, 'Invalid chat metadata');
    if (keep != null && (!Number.isInteger(keep) || keep < 0 || keep > previous.length || !Array.isArray(messages))) throw fail(400, 'Invalid message delta');
    const result = changed('chats', id, {
      ...(meta ?? current.value), id,
      messages: keep == null ? previous : previous.slice(0, keep).concat(messages),
    });
    return { head: result.head };
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, record] of sessions) {
      if (!record || record.expiresAt <= now) {
        try { revoke(key); }
        catch (error) { console.error('Could not remove expired session:', error.message); }
      }
    }
    for (const [ip, attempt] of attempts) if (attempt.until <= now) attempts.delete(ip);
  }, 60000);
  sweep.unref();

  return { local, username, generatedPassword: !local && !configuredPassword ? password : '', store, record, changed, checkHead, chatDelta, chatIndex, auth, authenticated, requireSameOrigin, checkPassword, signIn, signOut };
}

module.exports = { createWorkspace, fail, validId, token };
