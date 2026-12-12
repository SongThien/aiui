import { DEFAULT_SYSTEM_PROMPT } from './prompt-data.mjs';
import { normalizeTtsProvider, normalizeTtsSelection, resolveTts } from './tts-config.mjs';

const LEGACY_AGENT_ID = 'legacy-agent';

function toolNames(names) {
  return Array.isArray(names) ? [...new Set(names.filter((name) => typeof name === 'string' && name))] : [];
}

export function toolRoundLimit(value) {
  if (value == null || value === '') return 8;
  const limit = Math.floor(Number(value));
  return Number.isFinite(limit) ? Math.min(128, Math.max(1, limit)) : 8;
}

function normalizeAgents(agents, defaultRounds, legacyDisabledTools, ttsProviders) {
  if (!Array.isArray(agents)) return [];
  const ids = new Set();
  const profiles = [];
  for (const agent of agents) {
    if (typeof agent?.id !== 'string' || !agent.id || ids.has(agent.id)
      || typeof agent.name !== 'string' || !agent.name.trim()) continue;
    ids.add(agent.id);
    const tts = normalizeTtsSelection(agent.tts);
    if (!tts.providerId && typeof agent.tts?.endpoint === 'string' && agent.tts.endpoint.trim()) {
      const connection = normalizeTtsProvider(agent.tts);
      let provider = ttsProviders.find(({ endpoint, model, apiKey }) =>
        endpoint === connection.endpoint && model === connection.model && apiKey === connection.apiKey);
      if (!provider) {
        let id = `legacy-tts-${agent.id}`;
        while (ttsProviders.some((item) => item.id === id)) id += '-';
        provider = { ...connection, id, name: agent.name.trim() };
        ttsProviders.push(provider);
      }
      if (tts.voice && !provider.voices.includes(tts.voice)) provider.voices.push(tts.voice);
      tts.providerId = provider.id;
    }
    profiles.push({
      id: agent.id,
      name: agent.name.trim(),
      systemPrompt: typeof agent.systemPrompt === 'string' ? agent.systemPrompt : '',
      tools: toolNames(agent.tools).filter((name) => !legacyDisabledTools.includes(name)),
      allTools: agent.allTools === true,
      disabledTools: toolNames(agent.disabledTools),
      approvalTools: toolNames(agent.approvalTools),
      agenticTurns: toolRoundLimit(agent.agenticTurns ?? defaultRounds),
      unlimitedTurns: agent.unlimitedTurns === true,
      tts,
    });
  }
  return profiles;
}

export function normalizeAgentSettings(prefs) {
  const { agents: profiles, defaultAgentId, independentAgentTools, systemPrompt, disabledTools,
    approvalTools, agenticTurns, maxToolRounds, unlimitedTurns, ttsProviders: connections, ...other } = prefs;
  const rounds = agenticTurns ?? maxToolRounds;
  const legacyDisabled = defaultAgentId || independentAgentTools ? [] : toolNames(disabledTools);
  const ttsProviders = [...new Map((Array.isArray(connections) ? connections : []).map(normalizeTtsProvider)
    .filter(({ id, name, endpoint }) => id && name && endpoint).map((provider) => [provider.id, provider])).values()];
  const agents = normalizeAgents(profiles, toolRoundLimit(rounds), legacyDisabled, ttsProviders);
  const hasLegacySettings = [systemPrompt, disabledTools, approvalTools, rounds, unlimitedTurns].some((value) => value !== undefined);
  if (!defaultAgentId || !agents.length || hasLegacySettings) {
    const at = agents.findIndex((agent) => agent.id === LEGACY_AGENT_ID);
    const previous = agents[at];
    const legacy = {
      id: LEGACY_AGENT_ID,
      name: previous?.name || 'Assistant',
      systemPrompt: typeof systemPrompt === 'string' ? systemPrompt : previous?.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      allTools: disabledTools !== undefined || (previous?.allTools ?? true),
      tools: previous?.tools || [],
      disabledTools: disabledTools === undefined ? previous?.disabledTools || [] : toolNames(disabledTools),
      approvalTools: approvalTools === undefined ? previous?.approvalTools || [] : toolNames(approvalTools),
      agenticTurns: toolRoundLimit(rounds ?? previous?.agenticTurns),
      unlimitedTurns: (unlimitedTurns ?? previous?.unlimitedTurns) === true,
      tts: normalizeTtsSelection(previous?.tts),
    };
    if (at < 0) agents.unshift(legacy);
    else agents[at] = legacy;
  }
  const defaultId = agents.some((agent) => agent.id === defaultAgentId) ? defaultAgentId : agents[0].id;
  return { ...other, agents, defaultAgentId: defaultId, ttsProviders };
}

export function agentFor(prefs, selection) {
  // Saved chats without an explicit selection used the original Assistant profile.
  const id = selection?.agentId ?? (selection?.id ? LEGACY_AGENT_ID : prefs.defaultAgentId);
  return prefs.agents.find((agent) => agent.id === id) || prefs.agents.find((agent) => agent.id === prefs.defaultAgentId);
}

export function agentPrefs(prefs, chat) {
  const agent = agentFor(prefs, chat);
  if (!agent) return prefs;
  const { id, systemPrompt, allTools, tools, disabledTools, approvalTools, agenticTurns, unlimitedTurns, tts } = agent;
  return { ...prefs, agentId: id, systemPrompt, agentTools: allTools ? null : tools, disabledTools, approvalTools, agenticTurns, unlimitedTurns,
    tts: resolveTts(prefs.ttsProviders, tts) };
}

