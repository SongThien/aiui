/* Mock OpenAI-compatible provider for browser testing.
   - streams text
   - advertises two tool calls in one turn (parallel), then answers using the tool results
   - reports whether image/audio parts arrived
   Run: node test/mock-provider.js  (listens on 5198) */
const http = require('http');

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

let droppedOnce = false; // the mid-stream drop scenario fires once per server run

/* Exact-token endpoints in the llama.cpp shapes, for testing the context
   manager's token counting: /tokenize, /v1/tokenize, /api/tokenize and
   /v1/chat/completions/input_tokens. The "tokenizer" is deterministic —
   ceil(chars/2) — and deliberately far from any characters-per-token guess,
   so a test can tell an exact count from an estimate apart. input_tokens is
   served for the mock-vision model only, so another model exercises the
   per-string path. */
const mockTokens = (s) => Math.ceil(String(s ?? '').length / 2);
const mockRequestTokens = (j) => {
  let n = 1; // BOS
  for (const m of j.messages || []) {
    n += 4 + mockTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''));
    if (typeof m.reasoning_content === 'string') n += mockTokens(m.reasoning_content);
    for (const tc of m.tool_calls || []) n += 2 + mockTokens((tc.function?.arguments || '') + (tc.function?.name || ''));
  }
  if (j.tools?.length) n += 3 + mockTokens(JSON.stringify(j.tools));
  return n;
};

http.createServer(async (req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    const j = body ? JSON.parse(body) : {};

    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-vision' }, { id: 'mock-mini' }] }));
    }

    if (req.url === '/tokenize' || req.url === '/v1/tokenize' || req.url === '/api/tokenize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ tokens: new Array(mockTokens(j.content ?? j.prompt ?? '')).fill(791) }));
    }

    if (req.url === '/v1/chat/completions/input_tokens') {
      if (j.model !== 'mock-vision') { res.writeHead(404); return res.end('no counting for this model'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'response.input_tokens', input_tokens: mockRequestTokens(j) }));
    }

    if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end('nope'); }

    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer demo') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'bad key' } })); }

    // title side request (Settings → General → "Let the model generate a title"):
    // answer non-streaming JSON with a quoted title, the way real providers do
    const lastUser = (j.messages || []).filter((m) => m.role === 'user').pop();
    if (!j.stream && /Write a short title/.test(String(lastUser?.content || ''))) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: '"Mocked Model Title"' } }] }));
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });

    const hasImage = JSON.stringify(j.messages || []).includes('"image_url"');
    const hasAudio = JSON.stringify(j.messages || []).includes('"input_audio"');
    const toolMsgs = (j.messages || []).filter((m) => m.role === 'tool');
    const toolNames = (j.tools || []).map((t) => t.function.name);
    // reasoning the client sent back for an earlier round (the tool loop must echo it)
    const thinkBack = (j.messages || []).filter((m) => m.role === 'assistant' && (m.reasoning_content || m.reasoning)).length;

    // "drop" in the user text: kill this connection mid-stream once, then serve
    // normally — exercises the client's dropped-connection retry
    if (/drop/i.test(JSON.stringify((j.messages || []).filter((m) => m.role === 'user').map((m) => m.content)).slice(0, 400)) && !droppedOnce) {
      droppedOnce = true;
      sse(res, { choices: [{ delta: { reasoning_content: 'Thinking that will be lost when the conn' } }] });
      sse(res, { choices: [{ delta: { content: 'Partial text that the retry must roll b' } }] });
      setTimeout(() => res.destroy(), 30);
      return;
    }

    // canvas scenario: turn 1 writes an HTML doc, turn 2 renders it, turn 3 reports
    // whether the rendered image actually came back to the model as an image part
    const fresh = !(j.messages || []).some((m) => m.role === 'assistant');
    if (toolNames.includes('canvas__create') && toolMsgs.length === 0 && fresh) {
      sse(res, { choices: [{ delta: { reasoning_content: 'I will draft a small HTML document on the canvas first. ' } }] });
      // CANVAS_SLOW=1 holds the tool call back, so a test can delete the chat mid-run
      if (process.env.CANVAS_SLOW) await new Promise((r) => setTimeout(r, 5000));
      sse(res, { choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'cw', function: { name: 'canvas__create', arguments: JSON.stringify({ content: '<h1 style="color:#1e66f5">hello canvas</h1><p>rendered by the browser</p>' }) } }] } }] });
      sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      return res.end('data: [DONE]\n\n');
    }
    if (toolNames.includes('canvas__render') && toolMsgs.length === 1) {
      sse(res, { choices: [{ delta: { reasoning_content: 'Now let me render it and review it as an image. ' } }] });
      sse(res, { choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'cr', function: { name: 'canvas__render', arguments: '{}' } }] } }] });
      sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      return res.end('data: [DONE]\n\n');
    }

    // no canvas? first turn of a conversation -> advertise tool calls: every
    // advertised tool at once, so parallel execution is exercised
    if (toolNames.length && !toolMsgs.length && fresh) {
      for (const th of ['The user wants me to ', 'try every available tool at once. ']) {
        sse(res, { choices: [{ delta: { reasoning_content: th } }] });
        await new Promise((r) => setTimeout(r, 60));
      }
      toolNames.forEach((name, i) => {
        const arg = JSON.stringify({ text: `ping ${i + 1} from model` });
        sse(res, { choices: [{ delta: { role: 'assistant', tool_calls: [{ index: i, id: 'c' + (i + 1), function: { name, arguments: arg } }] } }] });
      });
      sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      return res.end('data: [DONE]\n\n');
    }

    const reply = toolMsgs.length
      ? `The ${toolMsgs.length} tool result${toolMsgs.length === 1 ? '' : 's'} I saw (their content is folded away, not restated here) came back ${hasImage ? 'with an image part' : 'as plain text'}. ${thinkBack ? `Thinking came back on ${thinkBack} earlier message(s).` : 'No thinking came back.'} Math check: $x = \\frac{-b}{2a}$ and $$E = mc^2$$. `
      : `Hello! I saw ${hasImage ? 'an image' : 'no image'} and ${hasAudio ? 'audio' : 'no audio'}. Math: $a^2 + b^2 = c^2$. `;

    for (const th of ['Let me think about this. ', 'I should answer directly. ']) {
      sse(res, { choices: [{ delta: { reasoning_content: th } }] });
      await new Promise((r) => setTimeout(r, 60));
    }

    const words = (reply + `Model ${j.model}, temp ${j.temperature}, tools: ${toolNames.join(',') || 'none'}.`).split(' ');
    for (const w of words) {
      sse(res, { choices: [{ delta: { content: w + ' ' } }] });
      await new Promise((r) => setTimeout(r, 40));
    }
    sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
    res.end('data: [DONE]\n\n');
  });
}).listen(Number(process.env.MOCK_PORT || 5198), () => console.log(`mock provider on http://localhost:${Number(process.env.MOCK_PORT || 5198)}`));