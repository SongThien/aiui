const value = (input) => typeof input === 'string' ? input.trim() : '';
const ids = (input) => [...new Set((Array.isArray(input) ? input : []).map(value).filter(Boolean))];

export function normalizeTtsSelection(config) {
  return {
    enabled: config?.enabled === true,
    requireSpeech: config?.requireSpeech === true,
    providerId: value(config?.providerId),
    voice: value(config?.voice),
  };
}

export function normalizeTtsProvider(config) {
  return {
    id: value(config?.id),
    name: value(config?.name),
    endpoint: value(config?.endpoint),
    model: value(config?.model),
    apiKey: value(config?.apiKey),
    models: ids(config?.models),
    voices: ids(config?.voices),
  };
}

export function resolveTts(providers, selection) {
  const provider = providers?.find(({ id }) => id === selection?.providerId);
  if (!provider) return null;
  const { endpoint, model, apiKey, voices } = provider;
  const { enabled, requireSpeech, voice } = selection;
  return { enabled, requireSpeech, endpoint, model, apiKey, voice: voices.includes(voice) ? voice : '' };
}

export function requiresSpeech(prefs) {
  return !!(prefs.tts?.enabled && prefs.tts.requireSpeech);
}

export function ttsEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash) {
      const path = url.pathname.replace(/\/+$/, '');
      if (!path || path === '/docs') url.pathname = '/v1/audio/speech';
      else if (path.endsWith('/v1')) url.pathname = `${path}/audio/speech`;
      return url;
    }
  } catch { /* report invalid URLs with the same message */ }
  throw new Error('Enter an HTTP or HTTPS speech endpoint.');
}

export function speechForSubmission(prefs, submission) {
  if (prefs.tts?.enabled && prefs.tts.endpoint && submission.speech) {
    return { agentId: prefs.agentId, text: submission.speech };
  }
}
