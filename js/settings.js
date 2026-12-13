/* settings.js — the settings sheet (eight categories, llama.cpp WebUI shape),
   the provider editor, the Models sheet, the composer model/reasoning popovers,
   the tools panel, and import/export. */
import { trackNewChat, markChatReplacement, fullChatsForExport, DEFAULTS, EMPTY_PROVIDER, PRESETS, applyUiPrefs, capsOf, chat, chats, composerDraft, deleteAllChats, detectCaps, flushSettings, importSettings, isRemoteRunning, modelDisplay, normalizeModels, prov, reasoningOf, running, saveChats, saveSettings, settings, withoutLegacyChatSettings } from './state.js';
import { normalizeSampling, SAMPLING_NUMS } from './sampling.js';
import { effortLabel, modelReasoning } from './sampling-core.mjs';
import { agentFor, toolRoundLimit } from './agents.mjs';
import { defaultImageLimit } from './prompt-data.mjs';
import { apiBase, headers, TITLE_DEFAULT_PROMPT } from './chat.js';
import { loadMcpList, mcpTools } from './mcp.js';
import { mediaGet, mediaPut } from './media-store.js';
import { api, guestMode, serverMode } from './server-api.js';
import { normalizeTtsProvider, normalizeTtsSelection, resolveTts, ttsEndpoint } from './tts-config.mjs';
import { playSpeech } from './tts.js';
import { $, esc, fmtTok, notify, toast, uid } from './util.js';
import { renderChatList, renderHints, renderThread, renderTokenHint } from './render.js';

let editingId = null;      // provider being edited in the settings form (null = new)

/* ------------------------------- provider form ------------------------------- */
// Provider shown in the form. editingId === null means "compose a new provider".
function formTarget() {
  if (editingId === null) return null;
  return settings.providers.find((p) => p.id === editingId) || null;
}

function blankProvider() {
  return { ...EMPTY_PROVIDER, id: uid(), name: '', models: [] };
}

function formValues() {
  return {
    name: $('provName').value.trim(),
    preset: $('presetSel').value,
    baseUrl: $('baseUrl').value.trim(),
    apiKey: $('provAccess').value.trim(),
    useProxy: $('useProxy').checked,
  };
}

/* ------------------------------- tabs ------------------------------- */
/* The category rail on the left of the sheet; the last one opened stays open. */
let settingsTab = 'general';

function openSettingsTab(id) {
  if (id === 'tts' && guestMode()) id = 'general';
  settingsTab = id;
  for (const b of $('settingsTabs').children) b.classList.toggle('active', b.dataset.tab === id);
  for (const p of document.querySelectorAll('#settings .tab-panel')) p.classList.toggle('hidden', p.dataset.panel !== id);
}

$('settingsTabs').onclick = (e) => {
  const b = e.target.closest('button[data-tab]');
  if (b) openSettingsTab(b.dataset.tab);
};

/* --------------------------- settings fields --------------------------- */
/* Every field maps straight onto a settings key. Checkboxes and selects commit
   the moment you touch them; numbers and text commit on blur/Enter or via the
   Save button — the hint in the footer shows when something is uncommitted. */
const NUM_FIELDS = ['contextWindow', 'compactAt', 'compactKeep', 'compactRounds', 'stripSummaryTokens', 'pasteAsFile', 'mcpTimeout', 'imageMaxEdge', 'videoFps', 'videoAskSeconds',
  'maxTokens', ...SAMPLING_NUMS];
const CHK_FIELDS = ['autoCompact', 'enterToSend', 'continueButton', 'notifySound', 'parallelTools', 'earlyParallelTools',
  'showStats', 'showTurnStats', 'showThinking', 'expandTools', 'compactSteps', 'userMarkdown', 'thinkingMarkdown',
  'fullCode', 'noAutoScroll', 'alwaysSidebar', 'modelCaps', 'micButton',
  'backend_sampling', 'autoSamplers', 'noReasoning', 'dropReasoning', 'canvasNet', 'sendOriginalVideo'];
import { compactMode } from './submission.mjs';

const SELECT_FIELDS = {
  compactMode: 'compactMode', samplingMode: 'samplingMode', themeSel: 'theme', titleModeSel: 'titleMode',
  pdfRenderSel: 'pdfRender', canvasEngineSel: 'canvasEngine', imageStoreSel: 'imageStore',
};
const TXT_FIELDS = ['titlePrompt', 'samplers', 'customJson', 'customCss'];
const AGENT_FIELDS = ['agentName', 'systemPrompt', 'agenticTurns', 'unlimitedTurns',
  'agentDescription', 'delegationEnabled', 'subAgents', 'maxConcurrentAgents', 'maxAgentDepth', 'delegateModel', 'delegateEffort', 'delegateTemperature',
  'agentTtsEnabled', 'agentTtsRequired', 'agentTtsProvider', 'agentTtsVoice'];
const changedFields = new Set();

// The title prompt only applies in "model" title mode — hide it otherwise.
// A blank field means "use the built-in prompt": show that text so the
// default is visible; the real default wording is never stored.
function syncTitlePromptLock() {
  const el = $('titlePrompt');
  const useDefault = settings.titleMode !== 'model';
  el.closest('.field').classList.toggle('hidden', useDefault);
  el.disabled = false;
  const v = (settings.titlePrompt || '').trim();
  if (!useDefault && !v) el.value = TITLE_DEFAULT_PROMPT;
}

function showUnsavedChanges() {
  const dirty = changedFields.size > 0;
  $('genHint').textContent = dirty ? 'Unsaved changes' : '';
  $('genHint').className = 'status' + (dirty ? ' err' : '');
}

// Parse one number field, clamped to its own min/max; blank/garbage → the default.
function readNum(id) {
  const el = $(id);
  const raw = el.value.trim();
  const d = DEFAULTS[id];
  if (raw === '') return d;
  let n = Number(raw);
  if (!Number.isFinite(n)) return d;
  const min = el.min, max = el.max; // '' = unbounded — Number('') is 0, which would clamp every unbounded field to zero
  if (min !== '') n = Math.max(Number(min), n);
  if (max !== '') n = Math.min(Number(max), n);
  const st = Number(el.step);
  if (!Number.isFinite(st) || Number.isInteger(st)) n = Math.round(n);
  return n;
}

function syncSamplingControls() {
  const custom = settings.samplingMode === 'custom';
  $('samplingFields').disabled = !custom;
  $('samplers').disabled = !!settings.autoSamplers;
  $('customJson').disabled = !custom;
  $('samplingHint').textContent = custom
    ? 'Leave sampling fields blank to use the provider’s values.'
    : 'Sampling values use the provider defaults.';
}

// "Keep original size" has no target edge to set — the field greys out with it.
function syncImageEdgeLock() {
  const original = settings.imageStore === 'original';
  const el = $('imageMaxEdge');
  el.disabled = original;
  el.closest('.field').title = original ? 'Only used when images are resized' : '';
}

function commitChanges() {
  if (!changedFields.size) return;
  const commit = (id, value, field = id) => {
    if (!changedFields.has(field)) return;
    settings[id] = value;
  };
  for (const id of NUM_FIELDS) commit(id, readNum(id));
  for (const id of CHK_FIELDS) commit(id, $(id).checked);
  for (const [field, id] of Object.entries(SELECT_FIELDS)) commit(id, $(field).value || DEFAULTS[id], field);
  for (const id of TXT_FIELDS) {
    const value = $(id).value;
    commit(id, id === 'titlePrompt' && value.trim() === TITLE_DEFAULT_PROMPT ? '' : value);
  }
  const agent = editedAgent();
  if (agent && AGENT_FIELDS.some((id) => changedFields.has(id))) {
    const [delegateProvider, delegateModel] = JSON.parse($('delegateModel').value || '["",""]');
    const updates = {
      description: $('agentDescription').value.trim(), delegateProvider, delegateModel,
      delegateEffort: $('delegateEffort').value.trim(),
      delegateTemperature: readNum('delegateTemperature') ?? '',
      delegationEnabled: $('delegationEnabled').checked,
      subAgents: [...$('subAgents').querySelectorAll('input:checked')].map(el => el.value),
      maxConcurrentAgents: Math.floor(readNum('maxConcurrentAgents') ?? 2),
      maxAgentDepth: Math.floor(readNum('maxAgentDepth') ?? 1),
      name: $('agentName').value.trim() || agent.name,
      systemPrompt: $('systemPrompt').value,
      agenticTurns: toolRoundLimit($('agenticTurns').value),
      unlimitedTurns: $('unlimitedTurns').checked,
      tts: editedTts(),
    };
    updateAgent(agent, updates);
    $('delegationOptions').hidden = !updates.delegationEnabled;
    $('agentName').value = updates.name;
    const option = [...$('agentProfile').options].find((item) => item.value === agent.id);
    if (option) option.textContent = agentOptionLabel({ id: agent.id, name: updates.name });
    $('agenticTurns').value = updates.agenticTurns;
    $('agenticTurns').disabled = updates.unlimitedTurns;
    fillAgentTts(updates.tts);
  }
  const json = settings.customJson.trim();
  if (json && settings.samplingMode === 'custom') {
    try { JSON.parse(json); }
    catch { toast('Custom JSON is not valid JSON — it is ignored until you fix it.', 'err'); }
  }
  changedFields.clear();
  showUnsavedChanges();
  const saved = saveSettings();
  applyUiPrefs();
  liveRepaint();
  syncSamplingControls();
  syncTitlePromptLock();
  syncImageEdgeLock();
  return saved;
}

// Cheap full re-paint after a display-affecting change.
function liveRepaint() {
  renderChatList(); renderThread(); renderHints(); renderTokenHint();
  renderCtxNote(); stampActiveProvider(); renderModelPop(); renderReasonPop();
}

for (const id of [...NUM_FIELDS, ...TXT_FIELDS, ...AGENT_FIELDS]) {
  $(id).oninput = () => { changedFields.add(id); showUnsavedChanges(); };
}
for (const id of [...NUM_FIELDS, ...TXT_FIELDS, ...AGENT_FIELDS, ...CHK_FIELDS, ...Object.keys(SELECT_FIELDS)]) {
  $(id).onchange = () => { changedFields.add(id); commitChanges(); };
}
$('saveAllSettings').onclick = async () => {
  try {
    const saved = changedFields.size ? commitChanges() : saveSettings();
    if (saved) {
      await flushSettings();
      toast('Settings saved.');
    }
  } catch (error) { toast(error.message, 'err'); }
};

$('resetSettings').onclick = () => {
  if (!confirm('Reset all settings to their defaults? Providers and chats are kept.')) return;
  const keep = { providers: settings.providers, active: settings.active, agents: settings.agents,
    defaultAgentId: settings.defaultAgentId, ttsProviders: settings.ttsProviders };
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, structuredClone(DEFAULTS), keep);
  saveSettings(); applyUiPrefs(); fillSettings(); renderHints();
  toast('Settings reset to defaults.');
};

/* ------------------------------ import/export ------------------------------ */
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const stamp = (el, ok, msg) => { el.className = 'status' + (ok === false ? ' err' : ok ? ' ok' : ''); el.textContent = msg; };

$('exportChats').onclick = async () => {
  try {
    const records = await fullChatsForExport([...chats]);
    download('aiui-chats-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(records, null, 2));
    stamp($('ioChatsStatus'), true, records.length + ' chats exported.');
  } catch (error) { stamp($('ioChatsStatus'), false, error.message); }
};

/* --------------------- one chat, everything that is in it ---------------------
   The export above keeps media as references — the bytes live in this browser's
   media store, so the file only moves to a machine that still has them. This
   one pulls every part the chat points at back out of the store (user uploads
   and tool-result media) and packs the bytes in, so the file is self-contained:
   another browser, another machine, or a plain text editor can read the whole
   conversation, tool calls and all. */
const chatMediaIds = (c) => {
  const ids = [];
  for (const m of c.messages || []) {
    for (const r of m.media || []) if (r?.id) ids.push(r.id);
    for (const tc of [...(m.toolCalls || []), ...(m.rounds || []).flatMap((r) => r.calls || [])])
      for (const r of tc.media || []) if (r?.id) ids.push(r.id);
  }
  return [...new Set(ids)];
};

export async function exportChat() {
  const active = chat();
  let c;
  try { if (active) [c] = await fullChatsForExport([active]); }
  catch (error) { toast(error.message, 'err'); return; }
  if (!c?.messages?.length) { toast('Nothing to export yet — send a message first.', 'err'); return; }
  const media = (await Promise.all(chatMediaIds(c).map((id) => mediaGet(id).catch(() => null))))
    .filter(Boolean)
    .map(({ id, kind, mime, name, bytes, dataUrl }) => ({ id, kind, mime, name, bytes, dataUrl }));
  const chatOut = structuredClone(c);
  delete chatOut._liveCalls; // mid-run scratch state, never part of the record
  const p = prov(c);
  const out = {
    app: 'aiui',
    kind: 'chat-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    provider: p?.id ? { name: p.name || p.id, model: p.model || '' } : null, // never the key or URL
    chat: chatOut,
    media,
  };
  const safe = (c.title || 'chat').replace(/[^\w- ]+/g, '').trim().slice(0, 40) || 'chat';
  download(`aiui-chat-${safe}-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out));
}

$('importChats').onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = async () => {
    try {
      const obj = JSON.parse(rd.result);
      // a one-chat export (the topbar button) wraps the chat and carries its
      // media bytes: put every part back under the exact id the chat quotes
      // first, so its aiui-media:// links resolve here just like they did there
      const single = obj && !Array.isArray(obj) && obj.chat?.id && Array.isArray(obj.chat.messages) ? obj : null;
      const arr = single ? [single.chat] : obj;
      if (!Array.isArray(arr)) throw new Error('the file is not a chat array');
      let added = 0, replaced = 0, media = 0;
      if (single) {
        for (const rec of single.media || []) {
          const got = await mediaPut({ ...rec, data: rec.dataUrl }, { store: 'original', keepId: true, chatId: single.chat.id });
          if (got) media++;
        }
      }
      for (const record of arr) {
        if (!record?.id || !Array.isArray(record.messages)) continue;
        const c = withoutLegacyChatSettings(record);
        const i = chats.findIndex((x) => x.id === c.id);
        if (i >= 0) { markChatReplacement(c); chats[i] = c; replaced++; } else { trackNewChat(c); chats.unshift(c); added++; }
      }
      saveChats(); renderChatList();
      const note = single ? `, ${media} media parts restored` : '';
      stamp($('ioChatsStatus'), true, `${added} chats added, ${replaced} replaced${note}.`);
    } catch (err) { stamp($('ioChatsStatus'), false, 'Import failed: ' + err.message); }
    e.target.value = '';
  };
  rd.readAsText(f);
};
$('deleteChats').onclick = async () => {
  if (!chats.length) return;
  if (!confirm(`Clean up all ${chats.length} chats? Every chat, its canvas document and all stored media are deleted. This cannot be undone.`)) return;
  await deleteAllChats();
  stamp($('ioChatsStatus'), null, 'All chats, canvas documents and stored media deleted.');
};
$('exportSettings').onclick = () => {
  download(`aiui-settings-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(settings, null, 2));
  stamp($('ioSettingsStatus'), true, 'Exported — the file contains your API keys, keep it private.');
};
$('importSettings').onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    try {
      const obj = JSON.parse(rd.result);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('the file is not a settings object');
      delete obj.reasoningEffort;
      delete obj.sendReasoningEffort;
      if (guestMode()) {
        delete obj.providers;
        delete obj.active;
        delete obj.ttsProviders;
      }
      normalizeSampling(obj);
      importSettings(obj);
      if (!Array.isArray(settings.providers)) settings.providers = [];
      if (!settings.providers.some((p) => p.id === settings.active)) settings.active = settings.providers[0]?.id || '';
      saveSettings(); applyUiPrefs(); fillSettings(); renderHints();
      stamp($('ioSettingsStatus'), true, 'Settings imported.');
    } catch (err) { stamp($('ioSettingsStatus'), false, 'Import failed: ' + err.message); }
    e.target.value = '';
  };
  rd.readAsText(f);
};

/* custom CSS: the Load button feeds the hidden file input; picking a file fills
   the textarea and applies immediately. */
$('loadCss').onclick = () => $('stylePick').click();
$('stylePick').onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    settings.customCss = String(rd.result);
    $('customCss').value = settings.customCss;
    changedFields.delete('customCss');
    saveSettings(); applyUiPrefs(); showUnsavedChanges();
    toast(`Custom CSS “${f.name}” applied.`);
  };
  rd.readAsText(f);
  e.target.value = '';
};

/* ------------------------------ fill the sheet ------------------------------ */
function fillSettings() {
  const target = formTarget();
  const p = target || blankProvider();
  $('presetSel').innerHTML = Object.entries(PRESETS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  $('presetSel').value = p.preset;
  $('provName').value = p.name;
  $('baseUrl').value = p.baseUrl;
  $('provAccess').value = p.apiKey;
  $('useProxy').checked = p.useProxy;
  for (const id of NUM_FIELDS) $(id).value = settings[id] ?? '';
  for (const id of CHK_FIELDS) $(id).checked = !!settings[id];
  $('compactMode').value = compactMode(settings.compactMode);
  $('samplingMode').value = settings.samplingMode === 'custom' ? 'custom' : 'provider';
  syncSamplingControls();
  $('themeSel').value = ['system', 'light', 'dark'].includes(settings.theme) ? settings.theme : 'system';
  $('titleModeSel').value = ['first', 'model'].includes(settings.titleMode) ? settings.titleMode : 'first';
  $('pdfRenderSel').value = ['image', 'text', 'file'].includes(settings.pdfRender) ? settings.pdfRender : 'image';
  $('canvasEngineSel').value = settings.canvasEngine === 'image' ? 'image' : 'live';
  $('imageStoreSel').value = ['original', 'fit', 'dynamic'].includes(settings.imageStore) ? settings.imageStore : 'dynamic';
  for (const id of TXT_FIELDS) $(id).value = settings[id] ?? '';
  syncTitlePromptLock();
  syncImageEdgeLock();
  $('saveProvider').textContent = target ? 'Save changes' : 'Save new provider';
  $('deleteProvider').classList.toggle('hidden', !target || settings.providers.length <= 1);
  $('provHint').textContent = target ? '' : 'Fields below are blank — fill them in and save.';
  $('provEditTitle').textContent = target ? `Editing “${target.name || target.baseUrl}”` : 'New provider';
  changedFields.clear();
  showUnsavedChanges();
  renderProviderList();
  renderCtxNote();
  fillAgentEditor();
  if (settingsTab !== 'tts' || $('settings').classList.contains('hidden')) fillTtsProviderEditor();
  renderToolGroups();
  renderModelPop();
  renderReasonPop();
  stampActiveProvider();
}

// Saved-provider list inside the Settings sheet.
function renderProviderList() {
  const el = $('provList');
  $('provNew').hidden = $('popAddProv').hidden = guestMode();
  if (!settings.providers.length) { el.innerHTML = '<p class="muted">No providers saved yet.</p>'; return; }
  el.innerHTML = settings.providers.map((p) => `
    <div class="prov-item" data-id="${esc(p.id)}">
      <div class="row">
        <b>${esc(p.name || p.baseUrl || 'unnamed')}</b>
        <span class="kind">${esc(p.preset)}</span>
        <span class="grow"></span>
        ${guestMode() ? '' : '<button class="ghost sm" data-act="edit">edit</button>'}
      </div>
      <div class="sub">
        ${esc(p.baseUrl || '—')} · ${p.models.length} model${p.models.length === 1 ? '' : 's'}
        · ${p.apiKey ? 'key set' : 'no key'}${p.useProxy ? ' · proxy' : ' · direct'}
      </div>
    </div>`).join('');
}

$('provList').onclick = (e) => {
  const button = e.target.closest('button[data-act="edit"]');
  if (!button) return;
  editingId = button.closest('.prov-item').dataset.id;
  fillSettings();
  openProvEditor();
};

/* the provider editor lives in its own popup: the tab above only lists them */
function openProvEditor() {
  $('provEdit').classList.remove('hidden');
  $('provName').focus();
}

function closeProvEditor() {
  $('provEdit').classList.add('hidden');
}

$('provNew').onclick = () => { editingId = null; fillSettings(); openProvEditor(); };

/* ------------------------- active provider / pills ------------------------- */
function stampActiveProvider() {
  const p = prov();
  $('providerName').textContent = p ? (p.name || PRESETS[p.preset]?.label || 'Custom') : 'No provider';
  $('providerDot').classList.toggle('on', !!apiBase());
  const { name, tags } = p?.model ? modelDisplay(p.models.find((m) => m.id === p.model) || { id: p.model }) : { name: 'no model', tags: [] };
  $('modelLabel').textContent = name;
  $('modelTags').textContent = tags.join(' · ');
  $('modelTags').classList.toggle('hidden', !tags.length);
  $('modelPill').title = p?.model ? modelDisplayTitle(name, tags) : 'Pick a model';
  const w = p?.model ? capsOf(p).ctx : 0;
  const badge = $('modelCtxBadge');
  badge.textContent = w ? fmtTok(w) : '';
  badge.title = w ? `${fmtTok(w)}-token context window` : '';
  badge.classList.toggle('hidden', !w);
  const { effort, defaultEffort } = reasoningOf();
  const e = effort || defaultEffort;
  $('reasonLabel').textContent = effortLabel(e) || 'Default';
  $('reasonPill').title = !effort && defaultEffort ? 'Provider default · ' + effortLabel(defaultEffort) : 'Reasoning effort';
  // mobile CSS keeps the pill icon-only to hold the composer bar to one row;
  // ".set" brings the label back when an effort is deliberately chosen
  $('reasonPill').classList.toggle('set', !!e);
}

/* --------------------- per-model capability chips --------------------- */
/* Edited on the Models sheet (one row per model), shown read-only in the model
   popover. `icon` is the class for an <i> element; `glyph` is the same glyph's
   codepoint in the icon font, for the places that can't hold elements. */
const CAP_DEFS = [
  { key: 'vision', icon: 'ri-image-line', glyph: '\uee4b', label: 'vision' },
  { key: 'audio', icon: 'ri-mic-line', glyph: '\uef50', label: 'audio' },
  { key: 'video', icon: 'ri-video-line', label: 'native video input' },
  { key: 'tools', icon: 'ri-tools-line', glyph: '\uf21b', label: 'tool calling' },
  { key: 'think', icon: 'ri-lightbulb-line', glyph: '\ueea9', label: "send this round's thinking back to the model" },
];
const CTX_SRC = { manual: 'pinned', meta: 'metadata', props: 'server /props', guess: 'heuristic', none: 'unknown' };

// One-liner under the context fields on the General tab.
function renderCtxNote() {
  const el = $('ctxDetected');
  if (!el) return;
  const p = prov();
  if (!p || !p.model) { el.textContent = ''; return; }
  const c = capsOf(p);
  const { name } = modelDisplay(p.models.find((m) => m.id === p.model) || { id: p.model });
  el.textContent = c.ctx
    ? `“${name}” looks like a ${fmtTok(c.ctx)}-token window (${CTX_SRC[c.ctxSrc] || c.ctxSrc}). Override it above, or per model on the Models sheet.`
    : `No context window known for “${name}” — set one above or per model on the Models sheet.`;
}

/* ------------------------------- open/close ------------------------------- */
function openSettings() {
  fillSettings(); openSettingsTab(settingsTab); $('settings').classList.remove('hidden'); loadMcpList();
}
function closeSettings() {
  commitChanges();
  $('settings').classList.add('hidden');
  // The canvas pane repainted-on-close hook (engine / network-access changes) —
  // dispatched rather than imported so settings.js and canvas.js stay decoupled.
  window.dispatchEvent(new CustomEvent('settingsSheetClosed'));
}

$('presetSel').onchange = () => {
  const p = PRESETS[$('presetSel').value];
  if (p.base) $('baseUrl').value = p.base;
  if (!$('provName').value) $('provName').value = p.label;
};

$('saveProvider').onclick = () => {
  const v = formValues();
  if (!v.baseUrl) { toast('Base URL is required.', 'err'); return; }
  let p = settings.providers.find((x) => x.id === editingId);
  const created = !p;
  if (created) { p = blankProvider(); settings.providers.push(p); }
  // Only provider fields are saved here — the model list (with its per-model
  // overrides) lives on the Models sheet and is left untouched.
  Object.assign(p, v);
  normalizeModels(p);
  if (!p.name) p.name = PRESETS[p.preset]?.label || 'Custom';
  if (!p.models.some((m) => m.id === p.model)) p.model = p.models[0]?.id || '';
  editingId = p.id;
  if (!settings.providers.some((x) => x.id === settings.active)) settings.active = settings.providers[0].id;
  saveSettings();
  fillSettings(); renderHints();
  closeProvEditor();
  toast(created ? `Provider “${p.name}” added — fetch its models on the Models sheet.` : `Provider “${p.name}” updated.`);
};

$('deleteProvider').onclick = () => {
  const i = settings.providers.findIndex((p) => p.id === editingId);
  if (i < 0 || settings.providers.length <= 1) return;
  const [gone] = settings.providers.splice(i, 1);
  if (settings.active === gone.id) settings.active = settings.providers[0].id;
  editingId = settings.active;
  saveSettings(); fillSettings(); renderHints();
  closeProvEditor();
  toast(`Provider “${gone.name || gone.baseUrl}” deleted.`);
};

/* ------------------------- composer model popover ------------------------- */
/* The picker, shaped like the editor's model dropdown: a provider strip up top
   (the provider being browsed carries the name, the rest stay icon-sized, "…"
   folds the overflow), then the provider's models — pinned ones first under a
   "Pinned" label — each row a single line with the effort and window on the
   right. The search field hides behind the strip's magnifier until asked for. */
const PROV_STRIP_MAX = 4;   // provider pills before the rest collapse behind "…"
let pickerProviderId = '';
const pickerProvider = () => {
  const current = prov();
  return pickerProviderId !== current.id && settings.providers.find((p) => p.id === pickerProviderId) || current;
};

function provInitial(p) {
  const s = String(p.name || PRESETS[p.preset]?.label || 'P').trim();
  return (s[0] || 'P').toUpperCase();
}

function isPinned(pid, mid) {
  const arr = settings.pinnedModels?.[pid];
  return !!arr && arr.includes(mid);
}

function togglePin(pid, mid) {
  const map = settings.pinnedModels || (settings.pinnedModels = {});
  const arr = map[pid] || (map[pid] = []);
  const i = arr.indexOf(mid);
  if (i >= 0) arr.splice(i, 1); else arr.unshift(mid);
  if (!arr.length) delete map[pid];
  saveSettings();
  renderModelPop();
}

function provPill(p, browsed) {
  const on = p.id === browsed;
  return `<button class="prov-pill${on ? ' active' : ''}" data-prov="${esc(p.id)}" title="${esc(p.name || p.baseUrl || 'provider')}">
    <span class="pv-ico">${esc(provInitial(p))}</span><span class="pv-name">${esc(p.name || p.baseUrl || 'provider')}</span>
  </button>`;
}

function pickerProviders(browsed) {
  const providers = [...settings.providers];
  const index = providers.findIndex((p) => p.id === browsed);
  if (index >= PROV_STRIP_MAX) {
    const [selected] = providers.splice(index, 1);
    providers.splice(PROV_STRIP_MAX - 1, 0, selected);
  }
  return providers;
}

function renderProvStrip(browsed) {
  const providers = pickerProviders(browsed);
  $('popProvStrip').innerHTML = providers.slice(0, PROV_STRIP_MAX).map((p) => provPill(p, browsed)).join('') +
    (providers.length > PROV_STRIP_MAX ? `<button class="prov-ico" data-more title="More providers"><i class="ri-more-line"></i></button>` : '');
  $('popProvMenu').classList.add('hidden');
}

function renderProvMenu() {
  const browsed = pickerProvider().id;
  $('popProvMenu').innerHTML = pickerProviders(browsed).slice(PROV_STRIP_MAX).map((p) => `
    <button class="prov-menu-item" data-prov="${esc(p.id)}">
      <span class="pv-ico">${esc(provInitial(p))}</span>${esc(p.name || p.baseUrl || 'provider')}
    </button>`).join('');
}

function modelTagBadges(tags) {
  return tags.map((tag) => `<span class="kind">${esc(tag)}</span>`).join('');
}

function modelDisplayTitle(name, tags) {
  return [name, ...tags.map((tag) => tag.toUpperCase())].join(' · ');
}

function matchesModelSearch(model, query) {
  return !query || model.id.toLowerCase().includes(query) || modelDisplay(model).name.toLowerCase().includes(query);
}

function modelRow(p, m, selected) {
  const c = capsOf(p, m.id);
  const { name, tags } = modelDisplay(m);
  const chips = settings.modelCaps ? CAP_DEFS.filter((cap) => c[cap.key]).map((cap) => `<span class="cap-chip on" title="${cap.label}"><i class="${cap.icon}"></i></span>`).join('') : '';
  const pinned = isPinned(p.id, m.id);
  const { effort, defaultEffort } = modelReasoning({ ...p, model: m.id }, m.id === selected ? chat() || composerDraft(null) : {});
  const eff = effortLabel(effort || defaultEffort);
  const meta = [eff, c.ctx ? fmtTok(c.ctx) : ''].filter(Boolean).join(' · ');
  return `<button class="pop-item model-option${m.id === selected ? ' active' : ''}" data-id="${esc(m.id)}" title="${esc(modelDisplayTitle(name, tags))}">
    <span class="model-caption">
      <span class="name">${esc(name)}</span>
      ${chips || tags.length ? `<span class="model-tags">${chips}${modelTagBadges(tags)}</span>` : ''}
    </span>
    <span class="pi-details">
      ${meta ? `<span class="pi-meta">${esc(meta)}</span>` : ''}
      <span class="pi-pin${pinned ? ' pinned' : ''}" data-pin="${esc(m.id)}" title="${pinned ? 'Unpin' : 'Pin to top'}"><i class="${pinned ? 'ri-pushpin-2-fill' : 'ri-pushpin-line'}"></i></span>
      <i class="ri-arrow-right-s-line pi-go"></i>
    </span>
  </button>`;
}

function renderModelPop() {
  const current = prov();
  const p = pickerProvider();
  const selected = p.id === current.id ? current.model : null;
  renderProvStrip(p.id);
  const query = $('modelSearch').value;
  $('popClearSearch').classList.toggle('hidden', !query);
  const q = query.trim().toLowerCase();
  const all = p.model && !p.models.some((m) => m.id === p.model) ? [...p.models, { id: p.model }] : p.models;
  const pins = (settings.pinnedModels?.[p.id] || []).map((id) => all.find((m) => m.id === id)).filter(Boolean);
  const f = (arr) => arr.filter((m) => matchesModelSearch(m, q));
  const pinned = f(pins);
  const plain = f(all.filter((m) => !pins.includes(m)));
  const sec = (label, arr) => (label && arr.length ? `<div class="pop-sec">${label}</div>` : '') + arr.map((m) => modelRow(p, m, selected)).join('');
  $('modelPopList').innerHTML = (pinned.length || plain.length)
    ? sec('Pinned', pinned) + sec('', plain)
    : `<p class="muted" style="padding:8px 10px">${all.length ? 'No models match your search.' : 'No models for this provider yet. Open Manage models to fetch them.'}</p>`;
}

$('popProvStrip').onclick = (e) => {
  if (e.target.closest('[data-more]')) {
    const menu = $('popProvMenu');
    if (menu.classList.contains('hidden')) renderProvMenu();
    menu.classList.toggle('hidden');
    return;
  }
  const pill = e.target.closest('.prov-pill');
  if (pill) { pickerProviderId = pill.dataset.prov; renderModelPop(); }
};
$('popProvMenu').onclick = (e) => {
  const it = e.target.closest('.prov-menu-item');
  if (!it) return;
  pickerProviderId = it.dataset.prov;
  renderModelPop();
};
function openModelsFromPicker() {
  const id = pickerProvider().id;
  closePops();
  openModelsModal(id);
}
$('popAllModels').onclick = openModelsFromPicker;
$('popAddProv').onclick = () => { closePops(); openSettings(); openSettingsTab('providers'); };
$('popClearSearch').onclick = () => {
  clearPickerSearch();
  $('modelSearch').focus();
};
function clearPickerSearch() {
  $('modelSearch').value = '';
  renderModelPop();
}
$('popSearchBtn').onclick = () => {
  const hidden = $('modelSearchWrap').classList.toggle('hidden');
  $('popSearchBtn').setAttribute('aria-expanded', String(!hidden));
  if (hidden) clearPickerSearch();
  else $('modelSearch').focus();
};
$('modelPopList').onclick = (e) => {
  const pin = e.target.closest('.pi-pin');
  if (pin) { togglePin(pickerProvider().id, pin.dataset.pin); return; }
  const it = e.target.closest('.pop-item');
  if (!it) return;
  const id = pickerProvider().id;
  closePops();
  chooseModel(id, it.dataset.id);
};
$('modelSearch').oninput = renderModelPop;
$('popManageModels').onclick = openModelsFromPicker;

function closePops() {
  pickerProviderId = '';
  $('modelPop').classList.add('hidden');
  $('reasonPop').classList.add('hidden');
  $('ctxPop').classList.add('hidden');
  $('popProvMenu')?.classList.add('hidden');
}

// Align a popover's right edge with its pill's right edge (pills sit at
// different x positions inside .composer-inner, and shift as labels resize).
function anchorPop(popId, pillId) {
  const pop = $(popId), pill = $(pillId);
  const inner = pop.parentElement;
  if (!inner) return;
  const ir = inner.getBoundingClientRect(), pr = pill.getBoundingClientRect();
  const right = Math.max(ir.right - pr.right, 0);
  const max = Math.max(ir.width - pop.offsetWidth - 8, 0);
  pop.style.right = `${Math.min(right, max)}px`;
}

$('modelPill').onclick = (e) => {
  e.stopPropagation();
  const wasHidden = $('modelPop').classList.contains('hidden');
  closePops();
  if (wasHidden) {
    $('modelSearchWrap').classList.add('hidden');
    $('popSearchBtn').setAttribute('aria-expanded', 'false');
    clearPickerSearch();
    $('modelPop').classList.remove('hidden');
    anchorPop('modelPop', 'modelPill');
    const list = $('modelPopList');
    list.scrollTop = 0;
    const selected = list.querySelector('.pop-item.active');
    if (selected) {
      const listBounds = list.getBoundingClientRect();
      const row = selected.getBoundingClientRect();
      if (row.bottom > listBounds.bottom) list.scrollTop = row.top - listBounds.top;
    }
  }
};
$('reasonPill').onclick = (e) => {
  e.stopPropagation();
  const wasHidden = $('reasonPop').classList.contains('hidden');
  closePops();
  if (wasHidden) { renderReasonPop(); $('reasonPop').classList.remove('hidden'); anchorPop('reasonPop', 'reasonPill'); }
};
document.addEventListener('click', (e) => {
  // a re-render triggered by the click itself (provider pills, model pins) can
  // detach the target — a detached node's closest() no longer reaches the pop,
  // and treating that as an "outside" click would slam the picker shut
  if (!e.target.isConnected) return;
  if (!e.target.closest('#modelPop') && !e.target.closest('#modelPill') && !e.target.closest('#reasonPop') && !e.target.closest('#reasonPill') && !e.target.closest('#ctxPop') && !e.target.closest('#tokenHint')) closePops();
});
addEventListener('resize', () => {
  if (!$('modelPop').classList.contains('hidden')) anchorPop('modelPop', 'modelPill');
  if (!$('reasonPop').classList.contains('hidden')) anchorPop('reasonPop', 'reasonPill');
  if (!$('ctxPop').classList.contains('hidden')) anchorPop('ctxPop', 'tokenHint');
});

/* ------------------------ composer reasoning popover ------------------------ */
const EFFORTS = ['minimal', 'low', 'medium', 'high'];

function renderReasonPop() {
  const { effort, defaultEffort, choices } = reasoningOf();
  const levels = ['', ...(choices ?? EFFORTS)];
  if (effort && !levels.includes(effort)) levels.push(effort);
  $('reasonPopList').innerHTML = levels.map((level) => `
    <button class="pop-item${effort === level ? ' active' : ''}" data-eff="${esc(level)}">
      <span class="pi-top"><span class="name">${esc(level ? effortLabel(level) : 'Provider default')}</span></span>
      ${level ? '' : `<span class="sub">${esc(effortLabel(defaultEffort) || 'Inherit from the provider')}</span>`}
    </button>`).join('') + '<button class="pop-foot" data-open-sampling>Sampling settings</button>';
}

$('reasonPopList').onclick = (e) => {
  if (e.target.closest('[data-open-sampling]')) {
    closePops();
    openSettings();
    openSettingsTab('sampling');
    return;
  }
  const it = e.target.closest('.pop-item');
  if (!it) return;
  const c = chat();
  const target = c || composerDraft(null);
  if (it.dataset.eff) target.reasoningEffort = it.dataset.eff;
  else delete target.reasoningEffort;
  delete target.sendReasoningEffort;
  if (c) saveChats();
  renderReasonPop(); stampActiveProvider();
  closePops();
};

/* ------------------------------- models sheet ------------------------------- */
const fetchingModels = new Set();

function openModelsModal(id = prov().id) {
  $('models').classList.remove('hidden');
  renderModelsModal(id);
  $('models').focus({ preventScroll: true });
}

function renderModelsModal(id) {
  const sel = $('mdlProv');
  // innerHTML below wipes the options, which would reset sel.value to the first
  // provider — remember the current pick (or the active one) and restore it.
  const current = prov();
  const browse = typeof id === 'string' ? id : sel.value;
  const keep = settings.providers.some((p) => p.id === browse) ? browse : current.id;
  sel.innerHTML = settings.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name || p.baseUrl || 'provider')}</option>`).join('') || '<option value="">No provider</option>';
  sel.value = keep;
  $('mdlClearSearch').classList.toggle('hidden', !$('mdlFilter').value);
  const p = settings.providers.find((x) => x.id === sel.value);
  const fetching = fetchingModels.has(p?.id);
  $('mdlFetch').disabled = !p || fetching;
  const q = $('mdlFilter').value.trim().toLowerCase();
  const wantCaps = [...document.querySelectorAll('#mdlFilters .flt.on')].map((b) => b.dataset.cap);
  const minCtx = Number($('mdlCtx').value || 0);
  const all = p ? (p.models.length ? p.models : (p.model ? [{ id: p.model }] : [])) : [];
  const rows = all.filter((m) => {
    if (!matchesModelSearch(m, q)) return false;
    if (!p) return false;
    const c = capsOf(p, m.id);
    if (wantCaps.some((k) => !c[k])) return false;
    if (minCtx && !(Number(m.ctx || c.ctx || 0) >= minCtx)) return false;
    return true;
  });
  $('mdlList').innerHTML = rows.map((m) => {
    const c = capsOf(p, m.id);
    const e = p.models.find((x) => x.id === m.id);
    const { name, tags } = modelDisplay(m);
    const active = p.id === current.id && m.id === current.model;
    const resetCaps = e?.manual ? '<button type="button" class="cap-chip" data-reset-caps aria-label="Reset capabilities to auto-detect" title="Reset capabilities to auto-detect"><i class="ri-refresh-line" aria-hidden="true"></i></button>' : '';
    return `<div class="mdl-row${active ? ' active' : ''}" data-id="${esc(m.id)}">
      <div class="mdl-nm">
        <div class="mdl-name-line"><b title="${esc(name)}">${esc(name)}</b>${modelTagBadges(tags)}${CAP_DEFS.map((cap) => `<button class="cap-chip${c[cap.key] ? ' on' : ''}${e?.manual ? ' manual' : ''}" data-cap="${cap.key}" aria-label="${cap.label}" aria-pressed="${c[cap.key]}" title="${cap.label} — ${e?.manual ? 'manual override' : 'auto-detected'}"><i class="${cap.icon}" aria-hidden="true"></i></button>`).join('')}${resetCaps}</div>
        <div class="mdl-raw-id">${esc(m.id)}</div>
      </div>
      <input class="cap-ctx" type="number" min="512" step="512" data-ctx value="${e?.ctxManual ? e.ctx : ''}" placeholder="${c.ctx || '?'}" aria-label="Context window in tokens for ${esc(m.id)}" title="Context window in tokens — blank keeps the detected value (${c.ctx || 'unknown'}, ${CTX_SRC[c.ctxSrc] || c.ctxSrc})">
      <input class="cap-ctx" type="number" min="0" step="1" data-max-images value="${Number.isSafeInteger(e?.maxImages) && e.maxImages >= 0 ? e.maxImages : ''}" placeholder="${defaultImageLimit(p.baseUrl, m.id) || 'Any'}" aria-label="Maximum images per request for ${esc(m.id)}" title="Maximum images per request. Blank uses the default. 0 is unlimited.">
      <button type="button" class="ghost sm mdl-use"${active ? ' disabled' : ''} aria-label="${active ? 'Current model' : 'Use ' + esc(m.id)}">${active ? 'Current' : 'Use'}</button>
    </div>`;
  }).join('') || '<p class="muted" style="padding:14px 18px">No models match — fetch models for this provider, or clear the filters.</p>';
  $('mdlNote').textContent = fetching ? 'Fetching models…' : `${rows.length} of ${all.length} models`;
}

$('mdlFilter').oninput = renderModelsModal;
function clearModelSearch() {
  $('mdlFilter').value = '';
  renderModelsModal();
  $('mdlFilter').focus();
}
$('mdlClearSearch').onclick = clearModelSearch;
$('mdlFilter').onkeydown = (e) => {
  if (e.key !== 'Escape' || !$('mdlFilter').value) return;
  e.preventDefault();
  e.stopPropagation();
  clearModelSearch();
};
$('mdlProv').onchange = renderModelsModal;
$('mdlCtx').onchange = renderModelsModal;
$('mdlFilters').onclick = (e) => {
  const b = e.target.closest('.flt');
  if (b) { b.setAttribute('aria-pressed', b.classList.toggle('on')); renderModelsModal(); }
};

// Edit one model entry of the picked provider, creating the entry when the row
// came from the bare p.model fallback (a provider with no saved models yet).
function editModel(pid, mid, edit) {
  const p = settings.providers.find((x) => x.id === pid);
  if (!p) return;
  let m = (p.models || []).find((x) => x.id === mid);
  if (!m) { m = { id: mid }; (p.models || (p.models = [])).push(m); }
  edit(p, m);
  normalizeModels(p);
  saveSettings();
  renderModelsModal(); renderModelPop(); stampActiveProvider(); renderHints();
}

$('mdlList').onclick = (e) => {
  const row = e.target.closest('.mdl-row');
  if (!row) return;
  if (e.target.closest('[data-reset-caps]')) {
    editModel($('mdlProv').value, row.dataset.id, (_p, m) => {
      delete m.manual;
      for (const { key } of CAP_DEFS) delete m[key];
    });
    return;
  }
  const chip = e.target.closest('.cap-chip');
  if (chip) {
    editModel($('mdlProv').value, row.dataset.id, (p, m) => {
      const cur = capsOf(p, m.id)[chip.dataset.cap];
      Object.assign(m, detectCaps(p, m)); // re-baseline to detected values
      m[chip.dataset.cap] = !cur;
      m.manual = true;
    });
    return;
  }
  if (e.target.closest('.mdl-use')) chooseModel($('mdlProv').value, row.dataset.id);
};
$('mdlList').onchange = (e) => {
  const images = e.target.closest('input[data-max-images]');
  if (images) {
    if (!images.validity.valid || (images.value && !Number.isSafeInteger(images.valueAsNumber))) {
      renderModelsModal();
      return;
    }
    editModel($('mdlProv').value, images.closest('.mdl-row').dataset.id, (p, m) => {
      if (images.value === '') delete m.maxImages;
      else m.maxImages = images.valueAsNumber;
    });
    return;
  }
  const inp = e.target.closest('input[data-ctx]');
  if (!inp) return;
  editModel($('mdlProv').value, inp.closest('.mdl-row').dataset.id, (p, m) => {
    const n = Math.floor(Number(inp.value));
    if (n >= 512) { m.ctx = n; m.ctxManual = true; } else { delete m.ctx; delete m.ctxManual; } // blank → detected again
  });
};
$('mdlFetch').onclick = () => {
  const p = settings.providers.find((x) => x.id === $('mdlProv').value);
  if (!p) { toast('Pick a provider first.', 'err'); return; }
  fetchIntoProvider(p);
};

// A model picked before the first message also becomes the default for new chats.
function chooseModel(pid, mid) {
  const provider = settings.providers.find((p) => p.id === pid);
  if (!provider) return;
  const c = chat();
  const selection = c || composerDraft(null);
  selection.providerId = pid;
  selection.modelId = mid;
  if (c) {
    saveChats();
  } else if (settings.active !== pid || provider.model !== mid) {
    settings.active = pid;
    provider.model = mid;
    saveSettings();
  }
  stampActiveProvider(); renderModelPop(); renderHints(); renderTokenHint(); renderThread();
  $('models').classList.add('hidden');
  toast(`Model set to ${$('modelPill').title}.`);
}

// Fetch /props + /models straight into a saved provider (the sheet's Fetch button).
async function fetchIntoProvider(p) {
  const note = $('mdlNote');
  if (!p.baseUrl) { note.textContent = 'That provider has no base URL — set one on the Providers tab.'; return; }
  if (fetchingModels.has(p.id)) return;
  fetchingModels.add(p.id);
  renderModelsModal();
  const base = apiBase(p);
  const auth = headers(p);
  try {
    let propsCtx = 0;
    try {
      const pr = await fetch(base + '/props', { headers: auth });
      if (pr.ok) propsCtx = Math.floor(Number((await pr.json()).n_ctx)) || 0;
    } catch { /* not llama.cpp */ }
    const r = await fetch(base + '/models', { headers: auth });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (!settings.providers.includes(p) || base !== apiBase(p)) return;
    const raw = (j.data || j.models || []).map((m) => (typeof m === 'string' ? { id: m } : m)).filter((m) => m && (m.id || m.name));
    const seen = new Set();
    const list = [];
    for (const entry of raw) {
      const id = String(entry.id || entry.name);
      if (seen.has(id)) continue;
      seen.add(id);
      const prev = (p.models || []).find((m) => m.id === id);
      // Manual per-model overrides survive the fetch untouched — the fetch only
      // refreshes what is detected. Every pinned flag is carried over, `think`
      // included.
      const e = { id, meta: entry, manual: !!prev?.manual, vision: prev?.vision, audio: prev?.audio, video: prev?.video, tools: prev?.tools, think: prev?.think, ctxManual: !!prev?.ctxManual, ctx: prev?.ctx };
      if (prev?.maxImages != null) e.maxImages = prev.maxImages;
      const d = detectCaps({ preset: p.preset, propsCtx }, e);
      if (!e.manual) Object.assign(e, d);
      if (!e.ctxManual) { e.ctx = d.ctx; e.ctxSrc = d.ctxSrc; }
      list.push(e);
    }
    list.sort((a, b) => a.id.localeCompare(b.id));
    p.models = list;
    p.propsCtx = propsCtx || Number(p.propsCtx) || 0;
    normalizeModels(p);
    if (!p.models.some((m) => m.id === p.model)) p.model = p.models[0]?.id || '';
    saveSettings();
    renderModelPop(); stampActiveProvider(); renderHints(); renderCtxNote();
    const kept = list.filter((m) => m.manual || m.ctxManual || m.maxImages != null).length;
    toast(`Loaded ${list.length} models for “${p.name || p.baseUrl}”${kept ? ` — ${kept} manual override${kept === 1 ? '' : 's'} kept` : ''}.`);
  } catch (err) {
    notify(err.message, 'err', { id: 'models-' + p.id, title: `Could not load models for ${p.name || p.baseUrl}` });
  } finally {
    fetchingModels.delete(p.id);
    renderModelsModal();
  }
}

/* ------------------------------- agents ------------------------------- */
let editingAgentId = '';
const editedAgent = () => agentFor(settings, { agentId: editingAgentId });
function editedTts() {
  const providerId = $('agentTtsProvider').value;
  return normalizeTtsSelection({
    providerId, enabled: !!providerId && $('agentTtsEnabled').checked, requireSpeech: $('agentTtsRequired').checked,
    voice: providerId === editedAgent()?.tts?.providerId ? $('agentTtsVoice').value : '',
  });
}
const updateAgent = (agent, updates) => {
  settings.agents = settings.agents.map((profile) => profile === agent ? { ...profile, ...updates } : profile);
};
const agentOptionLabel = ({ id, name }) => id === settings.defaultAgentId ? `${name} (default)` : name;
const agentOptions = (markDefault = false) => settings.agents.map((agent) =>
  `<option value="${esc(agent.id)}">${esc(markDefault ? agentOptionLabel(agent) : agent.name)}</option>`).join('');

function fillAgentEditor() {
  const agent = editedAgent();
  if (!agent) return;
  editingAgentId = agent.id;
  $('agentProfile').innerHTML = agentOptions(true);
  $('agentProfile').value = editingAgentId;
  $('agentName').value = agent.name;
  $('delegationSettings').hidden = !serverMode();
  $('agentDescription').value = agent.description || '';
  $('delegationEnabled').checked = !!agent.delegationEnabled;
  $('delegationOptions').hidden = !agent.delegationEnabled;
  $('subAgents').innerHTML = settings.agents.filter(a => a.id !== agent.id).map(a =>
    `<label class="check"><input type="checkbox" value="${esc(a.id)}" ${agent.subAgents?.includes(a.id) ? 'checked' : ''}> ${esc(a.name)}</label>`
  ).join('') || '<p class="muted">Create another agent to delegate tasks.</p>';
  $('maxConcurrentAgents').value = agent.maxConcurrentAgents ?? 2;
  $('maxAgentDepth').value = agent.maxAgentDepth ?? 1;
  $('delegateEffort').value = agent.delegateEffort || '';
  $('delegateTemperature').value = agent.delegateTemperature ?? '';
  const select = $('delegateModel');
  select.replaceChildren(new Option('Use caller’s model', ''));
  for (const provider of settings.providers) {
    const ids = new Set([provider.model, ...(provider.models || []).map(m => m.id)]);
    for (const id of ids) if (id) select.add(new Option((provider.name || provider.baseUrl) + ' / ' + id, JSON.stringify([provider.id, id])));
  }
  if (agent.delegateProvider) {
    const saved = JSON.stringify([agent.delegateProvider, agent.delegateModel]);
    if (![...select.options].some(o => o.value === saved)) select.add(new Option('Unavailable / ' + agent.delegateModel, saved));
    select.value = saved;
  }
  $('systemPrompt').value = agent.systemPrompt;
  $('agenticTurns').value = agent.agenticTurns;
  $('unlimitedTurns').checked = $('agenticTurns').disabled = agent.unlimitedTurns;
  fillAgentTts(agent.tts);
  $('makeDefaultAgent').disabled = agent.id === settings.defaultAgentId;
  $('deleteAgent').disabled = settings.agents.length <= 1;
}

function fillAgentTts(selection) {
  const tts = normalizeTtsSelection(selection);
  const provider = settings.ttsProviders.find(({ id }) => id === tts.providerId);
  $('agentTtsSettings').hidden = guestMode();
  $('agentTtsProvider').innerHTML = ttsProviderOptions('Select a provider');
  $('agentTtsProvider').value = provider?.id || '';
  const voices = provider?.voices || [];
  $('agentTtsVoice').innerHTML = '<option value="">Provider default</option>' + voices.map((voice) =>
    `<option value="${esc(voice)}">${esc(voice)}</option>`).join('');
  $('agentTtsVoice').value = voices.includes(tts.voice) ? tts.voice : '';
  $('agentTtsVoice').disabled = !provider;
  $('agentTtsEnabled').checked = !!provider && tts.enabled;
  $('agentTtsEnabled').disabled = !provider;
  $('agentTtsRequired').checked = tts.requireSpeech;
  $('agentTtsRequired').disabled = !provider || !tts.enabled;
  $('testAgentTts').disabled = !provider || testingTts;
  $('agentTtsStatus').textContent = '';
}

let editingTtsProviderId = '';
let ttsProviderEditorVersion = 0;
let ttsEditorModels = [];
let testingTts = false;

function ttsProviderOptions(placeholder) {
  return `<option value="">${esc(placeholder)}</option>` + settings.ttsProviders.map(({ id, name }) =>
    `<option value="${esc(id)}">${esc(name)}</option>`).join('');
}

function fillTtsProviderEditor() {
  ttsProviderEditorVersion++;
  $('ttsSettingsTab').classList.toggle('hidden', guestMode());
  const provider = settings.ttsProviders.find(({ id }) => id === editingTtsProviderId);
  editingTtsProviderId = provider?.id || '';
  $('ttsProviderProfile').innerHTML = ttsProviderOptions('New provider');
  $('ttsProviderProfile').value = editingTtsProviderId;
  $('deleteTtsProvider').disabled = !provider;
  $('ttsProviderName').value = provider?.name || '';
  $('ttsProviderEndpoint').value = provider?.endpoint || '';
  $('ttsProviderModel').value = provider?.model || '';
  ttsEditorModels = provider?.models || [];
  renderTtsModelOptions();
  $('ttsProviderKey').value = provider?.apiKey || '';
  $('ttsProviderVoices').value = provider?.voices.join('\n') || '';
  $('ttsProviderStatus').textContent = '';
}

function renderTtsModelOptions() {
  $('ttsProviderModels').innerHTML = ttsEditorModels.map((id) => `<option value="${esc(id)}"></option>`).join('');
}

$('fetchTtsProvider').onclick = async () => {
  const version = ttsProviderEditorVersion;
  const endpoint = $('ttsProviderEndpoint').value.trim();
  const apiKey = $('ttsProviderKey').value.trim();
  const status = $('ttsProviderStatus');
  const button = $('fetchTtsProvider');
  const stillEditing = () => version === ttsProviderEditorVersion && endpoint === $('ttsProviderEndpoint').value.trim()
    && apiKey === $('ttsProviderKey').value.trim();
  button.disabled = true;
  status.textContent = 'Fetching models and voices…';
  try {
    const speechEndpoint = ttsEndpoint(endpoint).href;
    const { models, voices } = await api('tts/discover', 'POST', { endpoint: speechEndpoint, apiKey });
    if (!stillEditing()) return;
    if (models.ids) {
      ttsEditorModels = models.ids;
      renderTtsModelOptions();
      if (!$('ttsProviderModel').value.trim() && models.ids.length === 1) $('ttsProviderModel').value = models.ids[0];
    }
    if (voices.ids) {
      const voiceField = $('ttsProviderVoices');
      voiceField.value = normalizeTtsProvider({ voices: [...voiceField.value.split('\n'), ...voices.ids] }).voices.join('\n');
    }
    const modelStatus = models.ids ? `${models.ids.length} ${models.ids.length === 1 ? 'model' : 'models'} found.` : `Models unavailable (${models.error}).`;
    const voiceStatus = voices.ids ? `${voices.ids.length} ${voices.ids.length === 1 ? 'voice' : 'voices'} found.` : `Voices unavailable (${voices.error}).`;
    status.textContent = `${modelStatus} ${voiceStatus}`;
  } catch (error) {
    if (stillEditing()) status.textContent = error.message;
  } finally {
    if (!stillEditing() && version === ttsProviderEditorVersion) status.textContent = '';
    button.disabled = false;
  }
};

$('ttsProviderProfile').onchange = (event) => {
  editingTtsProviderId = event.target.value;
  fillTtsProviderEditor();
};
$('newTtsProvider').onclick = () => {
  editingTtsProviderId = '';
  fillTtsProviderEditor();
  $('ttsProviderName').focus();
};
$('saveTtsProvider').onclick = async () => {
  const status = $('ttsProviderStatus');
  try {
    const provider = normalizeTtsProvider({
      id: editingTtsProviderId || uid(), name: $('ttsProviderName').value, endpoint: $('ttsProviderEndpoint').value,
      model: $('ttsProviderModel').value, apiKey: $('ttsProviderKey').value, models: ttsEditorModels,
      voices: $('ttsProviderVoices').value.split('\n'),
    });
    if (!provider.name) throw new Error('Enter a provider name.');
    provider.endpoint = ttsEndpoint(provider.endpoint).href;
    if (editingTtsProviderId) settings.ttsProviders = settings.ttsProviders.map((item) => item.id === provider.id ? provider : item);
    else settings.ttsProviders = [...settings.ttsProviders, provider];
    editingTtsProviderId = provider.id;
    fillTtsProviderEditor();
    fillAgentTts(editedAgent()?.tts);
    if (saveSettings()) {
      await flushSettings();
      if (editingTtsProviderId === provider.id) status.textContent = 'Provider saved.';
    }
  } catch (error) { status.textContent = error.message; }
};
$('deleteTtsProvider').onclick = async () => {
  const provider = settings.ttsProviders.find(({ id }) => id === editingTtsProviderId);
  if (!provider || !confirm(`Delete “${provider.name}”? Agents using it will have TTS turned off.`)) return;
  settings.ttsProviders = settings.ttsProviders.filter(({ id }) => id !== provider.id);
  settings.agents = settings.agents.map((agent) => agent.tts?.providerId === provider.id ? {
    ...agent, tts: normalizeTtsSelection({ requireSpeech: agent.tts.requireSpeech }),
  } : agent);
  fillTtsProviderEditor();
  fillAgentTts(editedAgent()?.tts);
  try {
    if (saveSettings()) await flushSettings();
    renderThread();
  } catch (error) { $('ttsProviderStatus').textContent = error.message; }
};

$('testAgentTts').onclick = async () => {
  const agentId = editingAgentId;
  const selection = editedTts();
  const config = resolveTts(settings.ttsProviders, selection);
  if (!config) return;
  const button = $('testAgentTts');
  const status = $('agentTtsStatus');
  testingTts = true;
  button.disabled = true;
  status.textContent = 'Generating audio…';
  try {
    const played = await playSpeech(config, 'Xin chào! This is a test of the selected voice.');
    if (editingAgentId === agentId) status.textContent = played ? 'Playing test audio.' : '';
  } catch (error) {
    if (editingAgentId === agentId) status.textContent = error.message;
  } finally {
    testingTts = false;
    button.disabled = !$('agentTtsProvider').value;
  }
};

export function renderAgentPicker() {
  const c = chat();
  const picker = $('chatAgent');
  const options = agentOptions();
  if (picker.dataset.options !== options) {
    picker.innerHTML = options;
    picker.dataset.options = options;
  }
  const agent = agentFor(settings, c || composerDraft(null));
  picker.value = agent?.id || '';
  picker.title = agent?.name || '';
  picker.disabled = running() || isRemoteRunning(c?.id);
}

$('chatAgent').onchange = (e) => {
  const c = chat();
  if (running() || isRemoteRunning(c?.id)) return;
  const target = c || composerDraft(null);
  target.agentId = e.target.value;
  if (c) saveChats();
  renderHints();
};

$('agentProfile').onchange = (e) => {
  const id = e.target.value;
  commitChanges();
  editingAgentId = id;
  fillAgentEditor();
  renderToolGroups();
};

$('addAgent').onclick = () => {
  commitChanges();
  const agent = { id: uid(), name: 'New agent', systemPrompt: '', tools: [], allTools: false, disabledTools: [],
    approvalTools: [], agenticTurns: agentFor(settings).agenticTurns, unlimitedTurns: false };
  settings.agents = [...settings.agents, agent];
  editingAgentId = agent.id;
  saveSettings();
  fillAgentEditor(); renderToolGroups(); renderAgentPicker();
  $('agentName').focus(); $('agentName').select();
};

$('makeDefaultAgent').onclick = () => {
  commitChanges();
  const agent = editedAgent();
  if (!agent || agent.id === settings.defaultAgentId) return;
  settings.defaultAgentId = agent.id;
  saveSettings();
  fillAgentEditor(); renderHints();
};

$('deleteAgent').onclick = () => {
  const agent = editedAgent();
  if (!agent || settings.agents.length <= 1 || !confirm(`Delete “${agent.name}”? Its chats will use the default agent.`)) return;
  commitChanges();
  settings.agents = settings.agents.filter(({ id }) => id !== agent.id);
  if (settings.defaultAgentId === agent.id) settings.defaultAgentId = settings.agents[0].id;
  saveSettings();
  fillAgentEditor(); renderToolGroups(); renderHints();
};

/* ------------------------------- tools panel ------------------------------- */
function renderToolGroups() {
  const agent = editedAgent();
  const box = $('agentToolGroups');
  if (!agent || !mcpTools.length) {
    box.innerHTML = '<p class="muted">No tools connected yet.</p>';
    $('toolsStatus').textContent = '';
    return;
  }
  const groups = new Map();
  for (const t of mcpTools) {
    const k = t.serverName || 'tools';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const selected = new Set(agent.allTools ? agent.disabledTools : agent.tools);
  const approvals = new Set(agent.approvalTools);
  let enabledCount = 0;
  box.innerHTML = [...groups.entries()].map(([name, tools]) =>
    `<div class="tool-group"><h4>${esc(name)}</h4>` + tools.map((t) => {
      const { name, description } = t.function;
      const label = esc(t.mcpName || name);
      const enabled = selected.has(name) !== agent.allTools;
      enabledCount += Number(enabled);
      return `<div class="tool-setting">
        <label class="check"><input type="checkbox" data-tool="${esc(name)}"${enabled ? ' checked' : ''}> ${label}<em>${esc((description || '').slice(0, 90))}</em></label>
        <label class="check tool-approval-setting"><input type="checkbox" data-approval="${esc(name)}" aria-label="Require approval for ${esc(name)}"${approvals.has(name) ? ' checked' : ''}${enabled ? '' : ' disabled'}> Require approval</label>
      </div>`;
    }).join('') + '</div>').join('');
  $('toolsStatus').textContent = `${enabledCount} of ${mcpTools.length} tools enabled`;
}

$('agentToolGroups').onchange = (e) => {
  const cb = e.target.closest('input[data-tool], input[data-approval]');
  const agent = editedAgent();
  if (!cb || !agent) return;
  const { tool, approval } = cb.dataset;
  const key = approval ? 'approvalTools' : agent.allTools ? 'disabledTools' : 'tools';
  const values = new Set(agent[key]);
  if (cb.checked !== (key === 'disabledTools')) values.add(approval || tool);
  else values.delete(approval || tool);
  updateAgent(agent, { [key]: [...values] });
  if (tool) {
    cb.closest('.tool-setting').querySelector('[data-approval]').disabled = !cb.checked;
    const count = $('agentToolGroups').querySelectorAll('input[data-tool]:checked').length;
    $('toolsStatus').textContent = `${count} of ${mcpTools.length} tools enabled`;
  }
  saveSettings(); renderHints();
};

$('openMcpFromTools').onclick = () => {
  closeSettings();
  $('mcp').classList.remove('hidden');
  loadMcpList();
};

export { CAP_DEFS, anchorPop, blankProvider, chooseModel, closePops, closeSettings, editingId, fetchIntoProvider, fillSettings, formTarget, formValues, openModelsModal, openSettings, openSettingsTab, renderModelPop, renderModelsModal, renderProviderList, renderReasonPop, renderToolGroups, stampActiveProvider, syncTitlePromptLock };
