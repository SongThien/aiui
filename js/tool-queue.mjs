// A complete JSON object is the earliest portable boundary in streamed tool
// arguments. Some providers send empty arguments or omit IDs until the end.
function inputReady(call) {
  if (!call.id || !call.name || !call.args?.trimEnd().endsWith('}')) return false;
  try {
    const args = JSON.parse(call.args);
    return args !== null && typeof args === 'object' && !Array.isArray(args);
  } catch {
    return false;
  }
}

export function createToolQueue({ parallel, early, signal, canStart, include, approve, execute, update }) {
  let nextIndex = 0;
  let nextStart = Promise.resolve();
  const pending = new AbortController();
  const gate = AbortSignal.any([signal, pending.signal]);
  const calls = [];
  const tasks = [];
  const queued = new Set();
  const stopped = { content: 'Stopped.', isError: true };

  function enqueue(call) {
    if (queued.has(call) || !include(call)) return;
    queued.add(call);
    calls.push(call);
    call.phase = 'queued';
    update(call);
    let release;
    const started = new Promise((resolve) => { release = resolve; });
    const begin = () => {
      call.phase = 'running';
      update(call);
      if (parallel) release();
    };
    const task = nextStart.then(async () => {
      let result = stopped;
      try {
        if (!gate.aborted) {
          const blocked = await approve(call, gate);
          if (!gate.aborted) result = blocked || await execute(call, begin, gate);
        }
      } catch (error) {
        if (!gate.aborted) result = { content: 'Tool call failed: ' + error.message, isError: true };
      } finally {
        if (signal.aborted) result = stopped;
        delete call.phase;
        call.result = result.content;
        call.isError = !!result.isError;
        if (result.images?.length) call.images = result.images;
        if (result.media?.length) call.media = result.media;
        release();
        update(call);
      }
    });
    nextStart = started;
    tasks.push(task);
  }

  return {
    calls,
    has: (call) => queued.has(call),
    stream(byIndex) {
      if (!parallel || !early) return;
      for (let call; (call = byIndex.get(nextIndex)) && inputReady(call) && canStart(call); nextIndex++) {
        enqueue(call);
      }
    },
    finish: (calls) => calls.forEach(enqueue),
    cancelPending: () => pending.abort(),
    settle: () => Promise.all(tasks),
  };
}
