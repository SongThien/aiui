/* Minimal MCP server over stdio, used only to verify the WebUI's MCP plumbing.
   Exposes echo_upper({text}) -> "TEXT" and echo_lower({text}) -> "text" */
const rl = require('readline').createInterface({ input: process.stdin });

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test-mcp', version: '1.0' } } });
  }
  if (m.method === 'notifications/initialized') return;
  if (m.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: m.id, result: { tools: [
      { name: 'echo_upper', description: 'Uppercase the given text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
      { name: 'echo_lower', description: 'Lowercase the given text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    ] } });
  }
  if (m.method === 'tools/call') {
    const text = (m.params.arguments || {}).text || '';
    const out = m.params.name === 'echo_lower' ? text.toLowerCase() : text.toUpperCase();
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: out }] } });
  }
  if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found: ' + m.method } });
});
