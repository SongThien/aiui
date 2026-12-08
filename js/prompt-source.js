import { capsOf, chatPromptRevision, requestPrefs, savedPromptHead } from './state.js';
import { api, serverMode } from './server-api.js';

const plans = new WeakMap();

export function useStoredPrompt(messages, chat, provider, delta, expectedHead) {
  if (serverMode()) {
    const { vision, think, tools, video, ctx } = capsOf(provider);
    const sendOriginalVideo = requestPrefs(chat).sendOriginalVideo !== false;
    const plan = async (refresh) => {
      const head = await savedPromptHead(chat, refresh || expectedHead != null);
      if (expectedHead != null && expectedHead !== head) throw new Error('Context changed. Reopen the panel and try again.');
      return { chatId: chat.id, head, delta: { ...delta, caps: { vision, think, tools, video, ctx }, sendOriginalVideo } };
    };
    plan.revision = () => chatPromptRevision(chat);
    plans.set(messages, plan);
  }
  return messages;
}

export const storedPromptOf = (messages) => plans.get(messages);

export async function estimateSavedPrompt(messages, tools) {
  const plan = storedPromptOf(messages);
  if (!plan) return null;
  const toolNames = tools?.map((tool) => tool.function?.name).filter(Boolean);
  const result = await api('generate', 'POST', { source: await plan(), request: {}, estimate: true, toolNames });
  return Number.isFinite(result.tokens) ? result.tokens : null;
}
