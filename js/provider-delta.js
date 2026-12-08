import { serverMode } from './server-api.js';
import { storedPromptOf } from './prompt-source.js';
import { limitProviderImages, modelImageLimit } from './prompt-data.mjs';

function targetUrl(endpoint) {
  if (endpoint.startsWith('/proxy/http/')) return 'http://' + endpoint.slice(12);
  if (endpoint.startsWith('/proxy/')) return 'https://' + endpoint.slice(7);
  return new URL(endpoint, location.origin).href;
}

export async function providerFetch(endpoint, body, { headers, signal, provider, turn } = {}) {
  if (!serverMode()) {
    const messages = limitProviderImages(body.messages, modelImageLimit(provider));
    return fetch(endpoint, { method: 'POST', headers, signal, body: JSON.stringify({ ...body, messages }) });
  }
  const { messages, ...request } = body;
  const plan = storedPromptOf(messages);
  if (!plan) throw Object.assign(new Error('The request must use a saved prompt source.'), { code: 'PROMPT_SAVE' });
  const count = /\/input_tokens\/?(?:[?#]|$)/.test(endpoint);
  const countTarget = count ? targetUrl(endpoint) : undefined;
  const { tools, stream, stream_options: streamOptions } = request;
  const toolNames = Array.isArray(tools) ? tools.map((tool) => tool.function?.name).filter(Boolean) : undefined;
  const providerHeaders = new Headers(headers);
  providerHeaders.delete('authorization');
  providerHeaders.set('content-type', 'application/json');
  const savedSource = async (refresh) => {
    try { return await plan(refresh); }
    catch (error) { throw Object.assign(new Error(error.message), { code: "PROMPT_SAVE" }); }
  };
  const post = async (refresh) => fetch('/api/generate', {
    method: 'POST', headers: providerHeaders, signal,
    body: JSON.stringify({ source: await savedSource(refresh), request: { stream, stream_options: streamOptions },
      toolNames, countTarget, turn }),
  });
  const response = await post();
  if (response.status !== 409 || response.headers.get('x-aiui-prompt-stale') !== '1') return response;
  await response.body?.cancel();
  return post(true);
}
