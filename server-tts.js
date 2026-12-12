const { fail } = require('./server-workspace');

const MAX_TEXT = 20_000;
const MAX_AUDIO = 24 * 1024 * 1024;
const AUDIO_TYPES = new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/ogg', 'audio/flac', 'audio/mp4', 'audio/webm']);

async function discover(config) {
  const { normalizeTtsProvider, ttsEndpoint } = await import('./js/tts-config.mjs');
  const { endpoint, apiKey } = normalizeTtsProvider(config);
  let target;
  try { target = ttsEndpoint(endpoint); }
  catch (error) { throw fail(400, error.message); }
  const base = target.pathname.replace(/\/(?:audio\/)?speech\/?$/, '').replace(/\/$/, '');
  const result = await Promise.all(['models', 'voices'].map(async (kind) => {
    try {
      const url = new URL(target);
      url.pathname = `${base}/${kind}`;
      const response = await fetch(url, {
        redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { error: `HTTP ${response.status}` };
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) return { error: 'Response is too large' };
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
      const list = Array.isArray(body) ? body : body?.data ?? body?.[kind];
      if (!Array.isArray(list)) return { error: 'Unrecognized response' };
      const ids = list.map((item) => typeof item === 'string' ? item : item?.id ?? item?.voice_id ?? item?.name)
        .filter((id) => typeof id === 'string' && id.trim() && !/[\r\n]/.test(id)).map((id) => id.trim());
      return { ids: [...new Set(ids)] };
    } catch (error) {
      return { error: error.name === 'TimeoutError' ? 'Request timed out' : 'Could not read list' };
    }
  }));
  return { models: result[0], voices: result[1] };
}

async function synthesize(res, { config, input }) {
  const { normalizeTtsProvider, normalizeTtsSelection, ttsEndpoint } = await import('./js/tts-config.mjs');
  const { endpoint, model, apiKey } = normalizeTtsProvider(config);
  const { voice } = normalizeTtsSelection(config);
  let target;
  try { target = ttsEndpoint(endpoint); }
  catch { throw fail(400, 'Enter an HTTP or HTTPS speech endpoint.'); }
  if (typeof input !== 'string' || !input.trim() || input.length > MAX_TEXT) {
    throw fail(400, 'Speech text must contain between 1 and 20,000 characters.');
  }
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.once('close', disconnect);
  try {
    const response = await fetch(target, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ input, ...(model ? { model } : {}), ...(voice ? { voice } : {}), response_format: 'wav' }),
    });
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || !AUDIO_TYPES.has(type)) {
      await response.body?.cancel();
      throw fail(502, response.ok ? 'The TTS server did not return audio.' : `TTS server returned HTTP ${response.status}.`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_AUDIO) throw fail(502, 'The TTS audio exceeds 24 MiB.');
      chunks.push(chunk);
    }
    if (!size) throw fail(502, 'The TTS server returned empty audio.');
    res.writeHead(200, { 'content-type': type, 'content-length': size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(Buffer.concat(chunks, size));
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error.status) throw error;
    throw fail(502, error.name === 'TimeoutError' ? 'The TTS server timed out.' : 'Could not reach the TTS server.');
  } finally {
    res.off('close', disconnect);
  }
}

module.exports = { discover, synthesize };
