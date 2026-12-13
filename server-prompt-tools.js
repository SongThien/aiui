const { fail, validId } = require('./server-workspace');

const namespaced = (server, name) => (server.replace(/[^\w-]/g, '_') + '__' + String(name).replace(/[^\w-]/g, '_')).slice(0, 64);

function schema(serverName, serverId, tool, builtIn = false) {
  return {
    type: 'function',
    serverId,
    serverName,
    mcpName: tool.name,
    function: {
      name: serverName === 'alarm' ? tool.name : namespaced(serverName, tool.name),
      description: String(tool.description || (builtIn ? (serverName === 'canvas' ? 'Canvas' : 'Alarm') + ' tool ' + tool.name
        : 'MCP tool ' + tool.name + ' from ' + serverName)).slice(0, 1000),
      parameters: tool.inputSchema?.type ? tool.inputSchema : { type: 'object', properties: {} },
    },
  };
}

async function promptTools(names, servers, discovered, configured = [], { omitUnavailable = false, all = false, requireSpeech = false, delegate } = {}) {
  if (names == null && !all) return undefined;
  if (!all && (!Array.isArray(names) || names.some((name) => !validId(name)))) throw fail(400, 'Invalid prompt tools');
  const [{ canvasToolDefs }, { alarmToolDefs }, { submissionToolFor }] = await Promise.all([
    import('./js/canvas-tool-core.mjs'), import('./js/alarm-definitions.mjs'), import('./js/submission.mjs'),
  ]);
  const available = new Map();
  const add = (tools) => {
    for (const tool of tools) if (!available.has(tool?.function?.name)) available.set(tool?.function?.name, tool);
  };
  for (const server of servers.values()) {
    if (server.enabled === false || server.transport === 'builtin') continue;
    add((discovered.get(server) || []).map((tool) => schema(server.name, server.id, tool)));
  }
  add(canvasToolDefs({ serverRender: true }).map((tool) => schema('canvas', 'canvas', tool, true)));
  add(alarmToolDefs().map((tool) => schema('alarm', 'alarm', tool, true)));
  add([submissionToolFor(requireSpeech)]);
  const { delegationTools, isDelegationTool } = await import('./js/agents.mjs');
  if (delegate) add(delegationTools);
  if (Array.isArray(configured)) add(configured.filter(t => !isDelegationTool(t?.function?.name)));
  if (all) return [...available.values()];
  return names.flatMap((name) => {
    const tool = available.get(name);
    if (!tool && omitUnavailable) return [];
    if (!tool) throw fail(409, 'Prompt tool is no longer available on the server: ' + name);
    return tool;
  });
}

module.exports = { promptTools };
