/* Context compaction, end to end, in a real browser. The mock provider
   counts requests exactly (ceil(chars/2)), so a chat is grown past the compact
   threshold (85% of an 8k window) by hand and prepareMessages is driven the
   way the run loop drives it — once per round:

     1. crossing the threshold compacts right away — strip is never allowed to
        absorb the overshoot forever while the meter sits in the warn zone;
     2. older tool work replays as a cached note or answer-only fallback, with
        the two newest completed tool turns left raw;
     3. old user + assistant turns are omitted oldest-first until the request
        reaches the compact-keep allowance;
     4. a forced press lands on the same compacted shape, floored at the limit,
        and a forced press on a chat that fits folds nothing at all (the depth
        comes from the measurement, not from the button);
     5. the strip caps never cut the freshest tool results.

   Run: node test/autocompact.test.mjs   (spawns its own server + mock provider) */
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const PORT = Number(process.env.TOKENS_PORT || 5179);
const MOCK = Number(process.env.MOCK_PORT || 5199);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'aiui-autocompact-'));

let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures++;
};

const waitUp = async (url, proc, what, log) => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    if (proc.exitCode != null) throw new Error(`${what} died:\n${log()}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${what} never came up:\n${log()}`);
};

let mlog = '', slog = '';
const mock = spawn(process.execPath, ['test/mock-provider.js'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: ['ignore', 'pipe', 'pipe'] });
const srv = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), AIUI_DATA: TMP, AIUI_MCP: join(TMP, 'mcp.json'), AIUI_PROVIDERS: join(TMP, 'providers.json') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
mock.stdout.on('data', (c) => (mlog += c)); mock.stderr.on('data', (c) => (mlog += c));
srv.stdout.on('data', (c) => (slog += c)); srv.stderr.on('data', (c) => (slog += c));

const browser = await chromium.launch({ executablePath: process.env.AIUI_CHROMIUM_PATH });
try {
  await waitUp(`http://localhost:${MOCK}/v1/models`, mock, 'mock provider', () => mlog);
  await waitUp(`${BASE}/api/mcp`, srv, 'server', () => slog);

  const page = await (await browser.newContext()).newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

  const out = await page.evaluate(async ({ mockBase }) => {
    const ctx = await import('/js/context.js');
    const st = await import('/js/state.js');
    st.settings.contextWindow = 8192;
    st.settings.compactAt = 85;
    st.settings.compactKeep = 65; // the post-compaction allowance under test (shipped default is 24)
    st.settings.autoCompact = true;

    // mock-vision counts whole requests exactly (ceil(chars/2) + framing);
    // its non-streaming endpoint answers summaries, which is all compaction
    // needs from the model here
    const p = { id: 'pc', preset: 'custom', baseUrl: `${mockBase}/v1`, apiKey: 'demo', useProxy: true, model: 'mock-vision', models: [] };

    // The chat, oldest first:
    //   turn0/turn1 — plain request+answer pairs (old prompts may be omitted),
    //   turn2       — a completed tool turn (one of the newest two: raw),
    //   turn3       — plain pair,
    //   active      — two heavy tool rounds to exercise the fresh-round fold.
    const filler = (n, tag) => `${tag} `.padEnd(8) + 'x'.repeat(n);
    const toolRound = (tag, chars) => ({
      text: filler(120, tag),
      calls: [{ id: 'call-' + tag, name: 'echo', args: JSON.stringify({ text: filler(200) }), result: filler(chars) }],
    });
    const c = { id: 'compact-test', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    const add = (m) => c.messages.push({ ...m, ts: c.messages.length });
    for (const i of [0, 1]) {
      add({ id: 'u' + i, role: 'user', content: filler(600, 'turn' + i) });
      add({ id: 'a' + i, role: 'assistant', content: filler(600, 'answ' + i), rounds: [] });
    }
    add({ id: 'u2', role: 'user', content: filler(600, 'turn2') });
    add({ id: 'a2', role: 'assistant', content: '', rounds: [toolRound('r2a', 900), { text: filler(600, 'final2'), calls: [] }], roundsFrom: 0 });
    add({ id: 'u3', role: 'user', content: filler(600, 'turn3') });
    add({ id: 'a3', role: 'assistant', content: filler(600, 'answ3'), rounds: [] });
    add({ id: 'uLive', role: 'user', content: filler(600, 'live') });
    add({ id: 'aLive', role: 'assistant', content: '', rounds: [toolRound('rL1', 2400), toolRound('rL2', 2400)], roundsFrom: 0 });

    const b = ctx.budget(p, { ctx: 0, tools: false, vision: false, think: false, audio: false });
    const allowance = ctx.compactAllowance(b.window);
    const tools = [];
    const request = () => ctx.buildMessages(c, p);
    const textOf = (msgs) => msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

    // 0. before the threshold: untouched request
    const before = request();
    await ctx.prepareMessages(c, { p, tools });
    const s0 = ctx.ctxStats();
    const untouched = JSON.stringify(before) === JSON.stringify(request());

    // pad the two oldest requests until the request crosses the threshold
    let crossedAt = 0, grown = false;
    for (let pad = 0; pad < 60; pad++) {
      for (const id of ['u0', 'u1']) c.messages.find((m) => m.id === id).content = filler(600 + pad * 300, id);
      await ctx.prepareMessages(c, { p, tools });
      const s = ctx.ctxStats();
      crossedAt = s.used;
      if (s.compacted) { grown = true; break; }
    }

    const s1 = ctx.ctxStats();
    const after = request();
    const text = textOf(after);
    const aLive = c.messages.find((m) => m.id === 'aLive');
    const a2 = c.messages.find((m) => m.id === 'a2');

    // Old user/assistant turns disappear oldest-first as complete pairs. A
    // tool turn's user prompt stays with the raw turn.
    const oldTurnIds = ['u0', 'u1', 'u3'];
    const promptFlags = oldTurnIds.map((id) => c.strippedSummary?.ids.includes(id));
    const answerFlags = ['a0', 'a1', 'a3'].map((id) => c.strippedSummary?.ids.includes(id));
    const firstKept = promptFlags.indexOf(false);
    const oldestTurnsStripped = promptFlags[0] && (firstKept < 0 || promptFlags.slice(firstKept).every((v) => !v));
    const turnPairsStripped = promptFlags.every((v, i) => v === answerFlags[i]);
    const answersMatchTurns = ['answ0', 'answ1', 'answ3'].every((s, i) => text.includes(s + ' ') === !promptFlags[i]);
    const liveVerbatim = text.includes('live ');
    const liveRaw = aLive.roundsFrom === 0 && text.includes('rL1') && text.includes('rL2');
    const cross = { to: c.summaryTo, hasT3: text.includes('turn3 '), hasF2: text.includes('final2'), a2from: a2.roundsFrom || 0, a2note: !!a2.earlySummary }; // the crossing state, before the forced press reshapes the chat
    const fitsAllowance = s1.used <= allowance + 200; // small slack for the round-down math

    // eager summaries: after a turn ends the app sweeps the chat in the
    // background (prefetchChat — the chat.js turn-end hook), so a later fold over
    // an older turn attaches its note with ZERO model calls. The two newest
    // completed tool turns stay raw.
    const eager = { id: 'eager', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    for (let i = 0; i < 4; i++) {
      eager.messages.push({ id: 'eu' + i, role: 'user', content: filler(600, 'eager-u' + i), ts: eager.messages.length });
      eager.messages.push({
        id: 'ea' + i, role: 'assistant', content: '',
        rounds: i === 0
          ? [toolRound('eR1', 2400), toolRound('eR2', 2400), { text: filler(600, 'finalE'), calls: [] }]
          : [toolRound('eR' + (i + 1), 700), { text: filler(150, 'finalE' + i), calls: [] }],
        roundsFrom: 0, ts: eager.messages.length,
      });
    }
    const ea = eager.messages[1];
    await ctx.prefetchChat(eager, p);
    const prefetched = !!ea.prefetched && !!ea.prefetched[ea.rounds.length - 1];
    // pad the user request (verbatim, never foldable) until a fold is demanded
    for (let pad = 0; pad < 90 && ctx.peek(eager, p, []).used <= Math.min(allowance, b.limit); pad++) {
      eager.messages[0].content = filler(600 + pad * 300, 'eager-u');
    }
    const overTarget = ctx.peek(eager, p, []).used > Math.min(allowance, b.limit);
    const calls = [];
    const realFetch = window.fetch;
    window.fetch = (...args) => { const u = String(args[0]); if (u.includes('/chat/completions') && !u.includes('input_tokens')) calls.push(u); return realFetch(...args); }; // completions only: the exact fit probes are tokenize calls, not model calls
    const eagerOk = await ctx.compact(eager, p, { force: true });
    window.fetch = realFetch;
    const eagerFold = eagerOk && overTarget && prefetched && !!ea.earlySummary
      && ea.roundsFrom === ea.rounds.length - 1 && calls.length === 0;
    const eagerReplay = textOf(ctx.buildMessages(eager, p));
    const recentRaw = eager.messages[5].roundsFrom === 0 && eager.messages[7].roundsFrom === 0
      && eagerReplay.includes('eR3') && eagerReplay.includes('eR4');

    // force is not a deeper fold: on a chat that fits the allowance, a press
    // leaves every round raw (the depth comes from the measurement, not from the
    // button that asked for it) — this is what "treat force like auto" pins.
    const shallow = { id: 'shallow', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    shallow.messages.push({ id: 'shu', role: 'user', content: filler(600, 'shallow-u'), ts: 0 });
    shallow.messages.push({ id: 'sha', role: 'assistant', content: '', rounds: [toolRound('shR1', 400), toolRound('shR2', 400), toolRound('shR3', 400)], roundsFrom: 0, ts: 1 });
    const shallowFolded = await ctx.compact(shallow, p, { force: true });
    const shallowRaw = !shallow.messages[1].roundsFrom && !shallow.messages[1].earlySummary && !shallow.summaryTo;
    const shallowOk = shallowRaw && !shallowFolded;
    const shallowReplay = textOf(ctx.buildMessages(shallow, p));
    const shallowAllRaw = shallowReplay.includes('shR1') && shallowReplay.includes('shR2') && shallowReplay.includes('shR3');

    st.settings.compactMode = 'submit';
    const manual = { id: 'manual-recent', title: 'Manual compact', messages: [
      { id: 'mc-u1', role: 'user', content: 'Previous request' },
      { id: 'mc-a1', role: 'assistant', turnSummary: 'Previous handoff',
        rounds: [toolRound('old-tool-output', 10000), { text: 'Previous final answer', calls: [] }] },
      { id: 'mc-u2', role: 'user', content: 'Resume the work' },
      { id: 'mc-a2', role: 'assistant', rounds: [toolRound('fresh-tool-output', 100)] },
    ] };
    const manualFoldedRecent = await ctx.compact(manual, p, { manual: true });
    const manualReplay = textOf(ctx.buildMessages(manual, p));
    const manualRecentOk = manualFoldedRecent
      && manualReplay.includes('Previous handoff') && manualReplay.includes('Previous final answer')
      && manualReplay.includes('Resume the work') && manualReplay.includes('fresh-tool-output')
      && !manualReplay.includes('old-tool-output') && manual.messages[1].rounds.length === 2;
    st.settings.compactMode = 'background';

    // The oldest of three completed tool turns has the big result, so it falls
    // back to the user prompt + final answer while the two newest stay raw.
    // The plain turn stays verbatim and the live turn keeps its round.
    const scaf = { id: 'scaf', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    scaf.messages.push({ id: 'su', role: 'user', content: filler(600, 'scaf-u'), ts: 0 });
    scaf.messages.push({ id: 'sa2', role: 'assistant', content: '', rounds: [toolRound('scR1', 6000), { text: filler(600, 'scFinal'), calls: [] }], roundsFrom: 0, ts: 1 });
    scaf.messages.push({ id: 'su2b', role: 'user', content: filler(200, 'scaf-t2b'), ts: 2 });
    scaf.messages.push({ id: 'sa2b', role: 'assistant', content: '', rounds: [toolRound('scR2', 100), { text: filler(100, 'scFinal2'), calls: [] }], roundsFrom: 0, ts: 3 });
    scaf.messages.push({ id: 'su2c', role: 'user', content: filler(200, 'scaf-t2c'), ts: 4 });
    scaf.messages.push({ id: 'sa2c', role: 'assistant', content: '', rounds: [toolRound('scR3', 100), { text: filler(100, 'scFinal3'), calls: [] }], roundsFrom: 0, ts: 5 });
    scaf.messages.push({ id: 'su3', role: 'user', content: filler(600, 'scaf-t3'), ts: 6 });
    scaf.messages.push({ id: 'sa3', role: 'assistant', content: filler(600, 'scaf-a3'), rounds: [], ts: 7 });
    scaf.messages.push({ id: 'sul', role: 'user', content: filler(600, 'scaf-live'), ts: 8 });
    scaf.messages.push({ id: 'sal', role: 'assistant', content: '', rounds: [toolRound('scL1', 1200)], roundsFrom: 0, ts: 9 });
    const scafCalls = [];
    window.fetch = (...args) => { const u = String(args[0]); if (u.includes('/chat/completions') && !u.includes('input_tokens')) scafCalls.push(u); return realFetch(...args); };
    await ctx.compact(scaf, p, { force: true });
    window.fetch = realFetch;
    const sal = scaf.messages.find((m) => m.id === 'sal');
    const scafTo1 = scaf.summaryTo;
    const scafAfter1 = await ctx.peekAsync(scaf, p, []);
    const scafReplay = textOf(ctx.buildMessages(scaf, p));
    const scafOldTurnSaved = scaf.strippedSummary?.ids.includes('su') && scaf.strippedSummary.ids.includes('sa2')
      && !scafReplay.includes('scR1') && scafCalls.length === 1;
    const scafRecent = scafReplay.includes('scaf-t3') && scafReplay.includes('scaf-a3') && !scaf.summaryTo;
    const scafLive = sal.roundsFrom === 0 && scafReplay.includes('scL1');

    // the forced press, where it has something to do: re-inflate the plain turn
    // and press — the fold must bring the request back under the floor while
    // the live turn stays untouched
    scaf.messages.find((m) => m.id === 'su3').content = filler(3600, 'scaf-t3');
    scaf.messages.find((m) => m.id === 'sa3').content = filler(3600, 'scaf-a3');
    const scafForceOk = await ctx.compact(scaf, p, { force: true });
    const scafForceText = textOf(ctx.buildMessages(scaf, p));
    const scafAfter = await ctx.peekAsync(scaf, p, []);
    const scafForce = scafForceOk && sal.roundsFrom === 0 && scafForceText.includes('scL1');
    const scafForceFits = scafAfter.used <= Math.min(allowance, b.limit) + 200;

    // Aborted tool turns have no final answer: compaction summarizes all
    // completed work and replays only the user prompt plus the summary note.
    const aborted = { id: 'aborted', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    aborted.messages.push({ id: 'abu', role: 'user', content: filler(300, 'aborted-u'), ts: 0 });
    aborted.messages.push({
      id: 'aba', role: 'assistant', content: '',
      rounds: [toolRound('abR1', 6500), toolRound('abR2', 6500), { text: filler(80, 'ab-partial'), calls: [] }],
      aborted: true, roundsFrom: 0, ts: 1,
    });
    const abortedCalls = [];
    window.fetch = (...args) => {
      const u = String(args[0]);
      if (u.includes('/chat/completions') && !u.includes('input_tokens')) abortedCalls.push(JSON.parse(args[1].body).messages[0].content);
      return realFetch(...args);
    };
    const abortedPrefetch = ctx.prefetchChat(aborted, p);
    const abortedCompact = ctx.compact(aborted, p, { force: true });
    const [abortedPrefetched, abortedOk] = await Promise.all([abortedPrefetch, abortedCompact]);
    window.fetch = realFetch;
    const abortedAssistant = aborted.messages[1];
    const abortedReplayMessages = ctx.buildMessages(aborted, p);
    const abortedReplay = textOf(abortedReplayMessages);
    const abortedSummary = abortedOk && !!abortedAssistant.earlySummary
      && abortedAssistant.roundsFrom === abortedAssistant.rounds.length
      && abortedReplay.includes('aborted-u') && abortedReplay.includes('[SummaryTool]')
      && !abortedReplay.includes('abR1') && !abortedReplay.includes('abR2')
      && !abortedReplayMessages.some((m) => m.role === 'tool') && abortedPrefetched && abortedCalls.length === 2
      && abortedCalls[0].includes('abR1') && abortedCalls[1].includes('Previous handoff:') && abortedCalls[1].includes('ab-partial');

    // An active, oversized turn summarizes its older rounds but keeps the
    // configured freshest round raw so the assistant can continue from it.
    const active = { id: 'active', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    active.messages.push({ id: 'acu', role: 'user', content: filler(300, 'active-u'), ts: 0 });
    active.messages.push({
      id: 'aca', role: 'assistant', content: '',
      rounds: [toolRound('activeR1', 4500), toolRound('activeR2', 4500), toolRound('activeR3', 4500)],
      roundsFrom: 0, ts: 1,
    });
    const activeCalls = [];
    window.fetch = (...args) => { const u = String(args[0]); if (u.includes('/chat/completions') && !u.includes('input_tokens')) activeCalls.push(u); return realFetch(...args); };
    st.settings.compactRounds = 2;
    const activeOk = await ctx.compact(active, p, { activeTurn: true, tools, force: true });
    st.settings.compactRounds = 1;
    window.fetch = realFetch;
    const activeAssistant = active.messages[1];
    const activeReplay = textOf(ctx.buildMessages(active, p));
    const activeSummary = activeOk && !!activeAssistant.earlySummary
      && activeAssistant.roundsFrom === 1 && activeReplay.includes('[SummaryTool]')
      && !activeReplay.includes('activeR1')
      && activeReplay.includes('activeR2')
      && activeReplay.includes('activeR3') && activeCalls.length === 1;

    // The same Background summaries turn may cross the threshold again in seconds.
    const repeat = { id: 'repeat-active', title: 't', messages: [
      { id: 'repeat-u', role: 'user', content: 'Continue the tool work.' },
      { id: 'repeat-a', role: 'assistant', rounds: [toolRound('repeatR1', 3800), toolRound('repeatR2', 3800)] },
    ] };
    const repeatAssistant = repeat.messages[1];
    st.settings.compactAt = 40;
    st.settings.compactKeep = 24;
    st.setBusy(true, repeat.id);
    await ctx.prepareMessages(repeat, { p, tools });
    const firstFold = repeatAssistant.roundsFrom;
    repeatAssistant.rounds.push(toolRound('repeatR3', 3800));
    await ctx.prepareMessages(repeat, { p, tools });
    const repeatedFold = firstFold === 1 && repeatAssistant.roundsFrom === 2 && ctx.ctxStats(repeat).compacted;
    st.setBusy(false, repeat.id);
    st.settings.compactAt = 85;
    st.settings.compactKeep = 65;

    // strip protection: the freshest 4 tool results ride untouched at every cap
    // level (recent tool output drives the very next step); the 5th-oldest is cut.
    const { capToolOutput } = await import('/js/context-history.js');
    const strip = [{ role: 'user', content: 'go' }];
    for (let i = 1; i <= 5; i++) strip.push({ role: 'tool', toolCallId: 't' + i, content: (i === 5 ? 'fresh ' : 'old ').repeat(400) });
    capToolOutput(strip, 50);
    const protectOk = strip[5].content.startsWith('fresh ') && strip[5].content.length > 200 && strip[1].content.length <= 90;

    // the anchor is chat-scoped: a baseline from one chat must not inflate a
    // different (small) chat's meter, and a request that shrank far below the
    // anchor (compaction, rewind) falls back to the plain estimate — the bug
    // that painted "2 messages · 156k/131k" on a tiny chat
    const tok = await import('/js/context-tokens.js');
    tok.calibrate(40_000, 150_000, 'chat-a'); // chat-a anchored at a 150k real prompt
    const otherChat = tok.anchoredEstimate(3_000, 'chat-b'); // a small chat must NOT inherit 150k
    const sameChatGrown = tok.anchoredEstimate(45_000, 'chat-a'); // same chat, grown: anchored delta
    const shrank = tok.anchoredEstimate(2_000, 'chat-a'); // compact shrank it far below the anchor
    const anchorOk = otherChat <= 12_000 && sameChatGrown > 150_000 && shrank <= 9_000;

    // a long tail of old user/assistant turn pairs is omitted oldest-first.
    const tail = { id: 'tail', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    for (let i = 0; i < 10; i++) {
      tail.messages.push({ id: 'tu' + i, role: 'user', content: filler(800, 'tail-u' + i) });
      tail.messages.push({ id: 'ta' + i, role: 'assistant', content: filler(800, 'tail-a' + i), rounds: [] });
    }
    tail.messages.push({ id: 'tl', role: 'user', content: filler(600, 'tail-live') });
    tail.messages.push({ id: 'tal', role: 'assistant', content: '', rounds: [toolRound('tR1', 2400), toolRound('tR2', 2400)], roundsFrom: 0 });
    const tailCalls = [];
    window.fetch = (...args) => { const u = String(args[0]); if (u.includes('/chat/completions') && !u.includes('input_tokens')) tailCalls.push(u); return realFetch(...args); };
    const tailOk = await ctx.compact(tail, p, { force: true, activeTurn: true, tools });
    window.fetch = realFetch;
    const tailTurnFlags = Array.from({ length: 10 }, (_, i) => tail.strippedSummary?.ids.includes('tu' + i));
    const tailAnswerFlags = Array.from({ length: 10 }, (_, i) => tail.strippedSummary?.ids.includes('ta' + i));
    const tailFirstKept = tailTurnFlags.indexOf(false);
    const tailOldestFirst = tailTurnFlags.some(Boolean)
      && (tailFirstKept < 0 || tailTurnFlags.slice(tailFirstKept).every((v) => !v));
    const tailReplay = textOf(ctx.buildMessages(tail, p));
    const tailPairsConsistent = tailTurnFlags.every((v, i) => v === tailAnswerFlags[i]);
    const tailReplayMatches = Array.from({ length: 10 }, (_, i) => tailReplay.includes(`tail-a${i} `) === !tailTurnFlags[i]).every(Boolean);
    const promptStripOk = tailOk && tailOldestFirst && tailPairsConsistent && tailReplayMatches
      && tailReplay.includes('tail-live ') && tailCalls.length > 0 && !tail.messages.at(-1).roundsFrom;

    // prefix fingerprint: a provider reuses its cached prefill only while the
    // request prefix is byte-stable — the fingerprint must keep an append-only
    // send fully reusable, and name a rewritten first message as the break
    const fpChat = { id: 'fp', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    fpChat.messages.push({ id: 'fpu1', role: 'user', content: filler(600, 'fp-u1'), ts: 0 });
    await ctx.prepareMessages(fpChat, { p, tools });
    fpChat.messages.push({ id: 'fpu2', role: 'user', content: filler(600, 'fp-u2'), ts: 1 });
    await ctx.prepareMessages(fpChat, { p, tools });
    const fpAppend = ctx.ctxStats().cache; // the fresh tail is the only re-read
    fpChat.messages[0].content = filler(600, 'fp-EDITED');
    await ctx.prepareMessages(fpChat, { p, tools });
    const fpEdit = ctx.ctxStats().cache; // the head changed: nothing is reusable

    // the fold is sized by the provider's own count, never the chars-per-token
    // guess: an image-heavy chat reads tiny to the guess (a flat IMAGE_TOKENS
    // per image) but enormous to the exact count (the mock counts data-URL
    // characters). A compact that trusted the guess would stop "at the
    // allowance" with the real request far above it; measured exactly, it
    // omits the oldest image prompts and lands under the allowance.
    st.settings.compactKeep = 50;
    const imgAllowance = ctx.compactAllowance(b.window);
    const img = { id: 'imgfold', title: 't', providerId: 'pc', summary: '', summaryTo: null, messages: [] };
    const pic = 'data:image/png;base64,' + 'A'.repeat(60_000);
    for (let i = 0; i < 2; i++) {
      img.messages.push({ id: 'iu' + i, role: 'user', content: [{ type: 'text', text: filler(400, 'iu' + i) }, { type: 'image_url', image_url: { url: pic } }], ts: img.messages.length });
      img.messages.push({ id: 'ia' + i, role: 'assistant', content: filler(300, 'ia' + i), rounds: [], ts: img.messages.length });
    }
    img.messages.push({ id: 'il', role: 'user', content: filler(200, 'ilive'), ts: img.messages.length });
    img.messages.push({ id: 'ila', role: 'assistant', content: filler(200, 'ilast'), rounds: [], ts: img.messages.length });
    const imgBefore = await ctx.peekAsync(img, p, []);
    const imgOk = await ctx.compact(img, p, { force: true });
    const imgAfter = await ctx.peekAsync(img, p, []);
    st.settings.compactKeep = 65; // back to the suite's setting

    const longNote = { id: 'long-note', providerId: 'pc', messages: [
      { id: 'user-note', role: 'user', content: 'test' },
      { id: 'assistant-note', role: 'assistant', rounds: [toolRound('note', 100)], roundsFrom: 1, earlySummary: 'x'.repeat(10002) },
    ] };
    await ctx.compact(longNote, p, { manual: true });
    if (!longNote.messages[1].earlySummary || longNote.messages[1].earlySummary.length >= 10002) throw new Error('5001 token note was not shortened');
    // The context bar belongs at the boundary after omitted history, not at
    // the end of the latest visible turn.
    const renderChat = st.startChat();
    renderChat.messages = [
      { id: 'bar-u0', role: 'user', content: 'omitted prompt', contextStripped: true },
      { id: 'bar-a0', role: 'assistant', content: 'omitted answer', rounds: [], contextStripped: true },
      { id: 'bar-u1', role: 'user', content: 'kept prompt' },
      {
        id: 'bar-a1', role: 'assistant', content: '',
        rounds: [toolRound('cache-round', 20), { text: 'kept answer', calls: [] }],
        earlySummary: 'cached tool summary', roundsFrom: 1,
      },
    ];
    const renderer = await import('/js/render.js');
    renderer.renderThread();
    const threadChildren = [...document.querySelector('.thread-inner').children].map((el) => el.className);
    const ctxBarAtBoundary = threadChildren.length === 3
      && threadChildren[0] === 'turn' && threadChildren[1] === 'ctx-bar' && threadChildren[2] === 'turn';
    const summaryIconPresent = !!document.querySelector('[data-mid="bar-a1"] .summary-cache');
    const roundsNoticeRemoved = !document.querySelector('.rounds-note');
    // A paginated chat retains summary metadata even when its source turns aren't loaded.
    renderChat.messages = renderChat.messages.slice(2);
    renderChat.strippedSummary = { text: 'Older work', ids: ['bar-u0', 'bar-a0'] };
    renderer.renderThread();
    const ctxBarBeforeLoadedTurns = document.querySelector('.thread-inner > .ctx-bar + .turn')
      ?.querySelector('[data-mid="bar-u1"]') != null;

    return {
      window: b.window, limit: b.limit, allowance, used0: s0.used, used1: s1.used, crossedAt,
      untouched, grown, compacted: s1.compacted,
      oldestTurnsStripped, turnPairsStripped, answersMatchTurns, liveVerbatim, liveRaw, fitsAllowance,
      protectOk, reqLen: after.length,
      scafOldTurnSaved, scafCalls: scafCalls.length, scafRecent, scafLive, scafForce, scafForceFits, scafForceOk, scafAfter: scafAfter.used,
      scafDebug: { to1: scafTo1, used1: scafAfter1.used, to: scaf.summaryTo, answerOnly: !!scaf.messages[1].contextAnswerOnly, from: scaf.messages[1].roundsFrom || 0, liveFrom: sal.roundsFrom || 0, head: scafReplay.slice(0, 300), forceHead: scafForceText.slice(0, 300) },
      abortedSummary, abortedCalls: abortedCalls.length,
      activeSummary, activeCalls: activeCalls.length, activeFrom: activeAssistant.roundsFrom || 0, repeatedFold,
      prefetched, eagerFold, eagerCalls: calls.length, eagerOver: overTarget, eagerFrom: ea.roundsFrom || 0, recentRaw,
      shallowOk, shallowAllRaw, shallowFrom: shallow.messages[1].roundsFrom || 0, manualRecentOk,
      anchorOk, otherChat, sameChatGrown, shrank,
      promptStripOk, tailCalls: tailCalls.length, tailStripped: tailTurnFlags.filter(Boolean).length,
      fpAppend, fpEdit,
      imgBefore: imgBefore.used, imgAfter: imgAfter.used, imgAllowance, imgOk,
      ctxBarAtBoundary, ctxBarBeforeLoadedTurns, threadChildren, summaryIconPresent, roundsNoticeRemoved,
      replay: after.map((m) => m.role + '|' + (typeof m.content === 'string' ? m.content.slice(0, 60) : JSON.stringify(m.content).slice(0, 60))).join('\n'),
      state: c.messages.map((m) => `${m.id}:${m.role}${m.contextStripped ? ' stripped' : ''}${m.rounds ? ` rounds=${m.rounds.length} from=${m.roundsFrom || 0}${m.earlySummary ? ' note' : ''}` : ' plain'}`).join(' '),
      summaryTo: c.summaryTo,
      cross,
    };
  }, { mockBase: `http://localhost:${MOCK}` });

  if (!out.promptStripOk || !out.eagerFold || !out.scafOldTurnSaved || !out.scafForce || !out.abortedSummary || !out.activeSummary) {
    console.log('debug replay:\n' + (out.replay || '') + '\nstate: ' + (out.state || '') + '\nsummaryTo: ' + (out.summaryTo || 'null') + '\ncross: ' + JSON.stringify(out.cross) + '\nscaf: ' + JSON.stringify(out.scafDebug));
  }

  ok('window budget is the expected slice', out.window === 8192 && out.limit > 0 && out.allowance > 0, `limit=${out.limit}, allowance=${out.allowance}`);
  ok('request untouched while it fits', out.untouched, `used0=${out.used0}`);
  ok('crossing the threshold compacts at once', out.grown && out.compacted, `used=${out.crossedAt}/${out.window}, final=${out.used1}`);
  ok('old user/assistant turn pairs strip oldest-first', out.oldestTurnsStripped && out.turnPairsStripped && out.answersMatchTurns);
  ok('compaction leaves the live tool turn raw', out.liveRaw);
  ok('the live turn\u2019s request stays verbatim at any fold depth', out.liveVerbatim);
  ok('the prompt fits the compact-keep allowance', out.fitsAllowance, `used=${out.used1} <= ${out.allowance}+200`);
  ok('without a handoff, the older complete turn goes into the rolling summary', out.scafOldTurnSaved, `completion calls=${out.scafCalls}`);
  ok('recent plain turns stay verbatim', out.scafRecent);
  ok('the live turn keeps its freshest round', out.scafLive);
  ok('a forced press folds a re-inflated turn back under the floor', out.scafForce && out.scafForceFits, `ok=${out.scafForceOk}, used=${out.scafAfter}, floor=${out.allowance}`);
  ok('an aborted tool turn becomes a summary note without a final answer', out.abortedSummary, `completion calls=${out.abortedCalls}`);
  ok('an oversized active turn summarizes older rounds and keeps the newest raw', out.activeSummary, `roundsFrom=${out.activeFrom}, completion calls=${out.activeCalls}`);
  ok('background summaries fold new active rounds again without waiting for the cooldown', out.repeatedFold);
  ok('strip leaves the freshest tool results intact', out.protectOk);
  ok('background sweep prefetches turn notes', out.prefetched);
  ok('a fold attaches its prefetched note without resummarizing the tool turn', out.eagerFold, `over target=${out.eagerOver}, roundsFrom=${out.eagerFrom}, additional completions: ${out.eagerCalls}`);
  ok('the two newest completed tool turns stay raw', out.recentRaw);
  ok('a press keeps every round raw when the chat fits (force is not deeper)', out.shallowOk, `roundsFrom=${out.shallowFrom}`);
  ok('the unpressed replay keeps all three tool rounds', out.shallowAllRaw);
  ok('manual compact replays the recent tool turn summary and preserves the latest work and original rounds', out.manualRecentOk);
  ok('an append-only send keeps the prefix reusable', out.fpAppend && out.fpAppend.kept === out.fpAppend.total - 1 && out.fpAppend.reuse > 0, JSON.stringify(out.fpAppend));
  ok('a rewritten first turn is named as the re-read start', out.fpEdit && out.fpEdit.kept === 1 && out.fpEdit.reuse < out.fpAppend.reuse, JSON.stringify(out.fpEdit)); // index 0 is the static system prompt
  ok('a compact is sized by the exact count, not the chars guess (image-heavy chat lands at the allowance)',
    out.imgOk && out.imgAfter <= out.imgAllowance + 700 && out.imgBefore > out.imgAllowance * 3,
    `before=${out.imgBefore}, after=${out.imgAfter}, allowance=${out.imgAllowance}`);
  ok('the context bar marks the boundary after stripped history', out.ctxBarAtBoundary, JSON.stringify(out.threadChildren));
  ok('the context bar precedes loaded turns when its summarized turns are outside the window', out.ctxBarBeforeLoadedTurns);
  ok('summarized messages show a cache icon instead of the folded-rounds line', out.summaryIconPresent && out.roundsNoticeRemoved);
  ok('a long turn tail is summarized oldest-first as complete pairs', out.promptStripOk, `stripped=${out.tailStripped}, completion calls=${out.tailCalls}`);
  ok('the calibration anchor stays in its own chat', out.anchorOk, `other=${out.otherChat}, grown=${out.sameChatGrown}, shrank=${out.shrank}`);
  ok('no page errors', pageErrors.length === 0, pageErrors[0] || '');
} catch (err) {
  ok('test ran', false, String(err?.message || err));
  console.log(mlog + slog);
} finally {
  await browser.close().catch(() => {});
  srv.kill(); mock.kill();
}
process.exit(failures ? 1 : 0);
