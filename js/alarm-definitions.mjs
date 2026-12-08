export const CONDITIONS = ['always', 'never', 'changed', 'contains', 'not_contains', 'regex',
  'eq', 'ne', 'gt', 'lt', 'gte', 'lte'];
export const MAX_REPEAT = 1000000;

const TOOL_REF = 'the probe: an MCP tool as spelled in the tool list, "server__tool" ("server/tool" works too)';
const DUR = 'a duration: "45s", "10m", "2h 30m", "1d" — or a plain number, which means seconds';

export function alarmToolDefs() {
  /* One monitor = a probe (the tool), a cadence (the schedule), a pass criterion
     (the condition) and an alert (the delivery). Terse on purpose: what a call
     does, plus the rule a wrong call breaks on. */
  const alarmArg = { type: 'string', description: 'which monitor, by name or id (as in alarm__list)' };
  return [
    {
      name: 'alarm__create_reminder',
      description: 'Create a direct reminder delivered as an app message at a chosen time, without calling a tool or asking a model to act.',
      inputSchema: { type: 'object', properties: {
        name: { type: 'string', description: 'optional label' },
        message: { type: 'string', description: 'the reminder text delivered directly' },
        schedule: { type: 'object', properties: {
          at: { type: 'string', description: 'ISO date/time for a one-time reminder' },
          start_after: { type: ['string', 'number'], description: DUR + ' until the first reminder' },
          interval: { type: ['string', 'number'], description: DUR + ' between recurring reminders' },
          repeat_count: { type: 'number', description: 'number of deliveries; 0 or omitted means unlimited for recurring reminders' },
        } },
        delivery: { type: 'object', properties: { target: { type: 'string', description: 'current chat, new chat, or chat id' } } },
      }, required: ['message', 'schedule'] },
    },
    {
      name: 'alarm__list',
      description: 'List the monitors and time reminders this browser runs, with their next run, target, and latest status.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'alarm__create',
      description: 'Watch a tool: probe it on a cadence, judge each result, and deliver a message to a chat when the criterion passes. Nothing is visible to you until it fires - to see the probe\'s answer now, call the tool yourself.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'label: letters/digits/-/_ only, unique ("alarm" is reserved)' },
          schedule: {
            type: 'object',
            description: 'the cadence',
            properties: {
              start_after: { type: ['string', 'number'], description: DUR + '. Grace before the first probe - "remind me in 2h" is start_after "2h": the probe does not run before then. Omit or 0 to probe right away' },
              interval: { type: ['string', 'number'], description: DUR + '. Gap between probes (1s to 30d). "in 2h, then every 5m" is start_after "2h" + interval "5m"' },
              repeat_count: { type: 'number', description: `probes before the monitor disarms itself (0 or omitted = keep probing, up to ${MAX_REPEAT})` },
            },
          },
          action: {
            type: 'object',
            description: 'the probe',
            properties: {
              tool: { type: 'string', description: TOOL_REF },
              args: { type: 'object', description: 'arguments passed to the probe every round - the tool\'s own payload, never the chat text (that is delivery.message)' },
            },
            required: ['tool'],
          },
          condition: {
            type: 'object',
            description: 'the pass criterion; when it holds, the alert is delivered',
            properties: {
              type: { type: 'string', enum: CONDITIONS, description: '"always" every probe; "changed" when the output differs from the last probe; "contains"/"not_contains" (case-insensitive); "regex"; "eq"/"ne" on the whole trimmed output; "gt"/"lt"/"gte"/"lte" compare the first number in the output with value' },
              value: { type: 'string', description: 'what the criterion compares with - a number for gt/lt/gte/lte, empty for always/changed/never' },
            },
            required: ['type'],
          },
          delivery: {
            type: 'object',
            description: 'where the alert lands, and optionally whether the model should act on a match',
            properties: {
              target: { type: 'string', description: '"new" (a chat made for it), "this_chat" (the chat you are in), or another chat\'s id in this browser' },
              message: { type: 'string', description: 'what the model reads, right after the probe and its output. Placeholders: ' + '{name} {server} {tool} {condition} {value} {time} {output}' },
              ask_ai: { type: 'boolean', description: 'ask the model to act on a match; default false delivers the message directly' },
            },
          },
          enabled: { type: 'boolean', description: 'arm it straight away (default true)' },
        },
        required: ['name', 'action', 'schedule'],
      },
    },
    {
      name: 'alarm__update',
      description: 'Edit a monitor or time reminder: send only the sections (or section fields) to change. enabled:true re-arms a disarmed one.',
      inputSchema: {
        type: 'object',
        properties: {
          alarm: alarmArg,
          name: { type: 'string' },
          schedule: {
            type: 'object',
            properties: {
              start_after: { type: ['string', 'number'], description: DUR + '; setting it re-anchors the grace from now' },
              interval: { type: ['string', 'number'], description: DUR },
              repeat_count: { type: 'number', description: 'probes before disarming, 0 for unlimited' },
            },
          },
          action: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: TOOL_REF },
              args: { type: 'object', description: 'new arguments for the probe' },
            },
          },
          condition: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: CONDITIONS },
              value: { type: 'string' },
            },
          },
          delivery: {
            type: 'object',
            properties: {
              target: { type: 'string', description: '"new", "this_chat" or a chat id' },
              message: { type: 'string' },
              ask_ai: { type: 'boolean', description: 'whether to ask the model to act when the condition matches' },
            },
          },
          enabled: { type: 'boolean' },
        },
        required: ['alarm'],
      },
    },
    {
      name: 'alarm__preview',
      description: 'Check a monitor once without delivering, changing its schedule, or changing its stored state.',
      inputSchema: { type: 'object', properties: { alarm: alarmArg }, required: ['alarm'] },
    },
    {
      name: 'alarm__run',
      description: 'Probe once, now: one check, out of turn, with the cadence left untouched. The tool call and its message are injected into the target chat if the criterion passes.',
      inputSchema: {
        type: 'object',
        properties: { alarm: alarmArg },
        required: ['alarm'],
      },
    },
    {
      name: 'alarm__pause',
      description: 'Arm or disarm a monitor. Re-arming also resets its fire counter unless you say otherwise.',
      inputSchema: {
        type: 'object',
        properties: {
          alarm: alarmArg,
          enabled: { type: 'boolean', description: 'false to disarm, true to arm' },
          resetFires: { type: 'boolean', description: 'set the fire counter back to 0 when re-arming (default true)' },
        },
        required: ['alarm', 'enabled'],
      },
    },
    {
      name: 'alarm__remove',
      description: 'Delete a monitor for good.',
      inputSchema: { type: 'object', properties: { alarm: alarmArg }, required: ['alarm'] },
    },
    {
      name: 'alarm__servers',
      description: 'List the MCP servers and the tools that can serve as a probe (spell them "server__tool" for action.tool).',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
}

