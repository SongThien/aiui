function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

function parse(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function summary(value) {
  if (Array.isArray(value)) return 'Array [' + value.length + ']';
  if (value && typeof value === 'object') return 'Object {' + Object.keys(value).length + '}';
  return value === '' ? '""' : String(value);
}

export function compactArgs(raw) {
  if (!raw) return '';
  const args = parse(raw);
  if (args === undefined) return raw.slice(0, 120).replace(/\s+/g, ' ').trim();
  if (!args || typeof args !== 'object' || Array.isArray(args)) return summary(args);
  const parts = [];
  for (const [key, value] of Object.entries(args)) {
    parts.push(key + ' = ' + summary(value).slice(0, 120).replace(/\s+/g, ' '));
    if (parts.join(' · ').length > 90) break;
  }
  return parts.join(' · ');
}

function parameter(key, value) {
  const row = element('div', null, 'tool-param');
  row.append(element('code', key));
  if (value && typeof value === 'object') {
    const details = element('details');
    details.append(element('summary', summary(value)));
    // Avoid formatting large nested values until the user opens them.
    details.ontoggle = () => {
      if (details.open && details.childElementCount === 1) {
        details.append(element('pre', JSON.stringify(value, null, 2)));
      }
    };
    row.append(details);
  } else {
    row.append(element('div', summary(value), typeof value === 'string' ? 'param-text' : 'param-literal'));
  }
  return row;
}

function outputView(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    return element('pre', value === '' ? '(empty)' : String(value), 'output-text');
  }
  const details = element('details', null, 'output-json');
  details.append(element('summary', summary(value)));
  function fill() {
    if (!details.open || details.childElementCount > 1) return;
    const rows = element('div', null, 'tool-params');
    const keys = Object.keys(value);
    if (!keys.length) rows.append(element('small', Array.isArray(value) ? '[]' : '{}'));
    let index = 0;
    const more = element('button', 'Show more', 'output-more');
    more.type = 'button';
    function appendPage() {
      more.remove();
      const end = Math.min(index + 50, keys.length);
      for (; index < end; index++) {
        const key = keys[index], item = value[key];
        if (item && typeof item === 'object') {
          const row = element('div', null, 'tool-param');
          row.append(element('code', key), outputView(item, depth + 1));
          rows.append(row);
        } else rows.append(parameter(key, item));
      }
      if (index < keys.length) rows.append(more);
    }
    more.onclick = appendPage;
    appendPage();
    details.append(rows);
  }
  details.ontoggle = fill;
  details.open = depth === 0;
  fill();
  return details;
}

export const toolInput = (raw, previous) => toolValue(raw, previous, false);
export const toolOutput = (raw, previous) => toolValue(raw, previous, true);

function toolValue(raw, previous, output) {
  if (previous && previous.sourceText === raw) return previous;
  const box = element('div', null, output ? 'kv out tool-output' : 'kv in tool-input');
  box.sourceText = raw;
  const header = element('div', null, 'tool-input-head');
  header.append(element('span', output ? 'Output' : 'Input'));
  const content = element('div', null, 'tool-input-content');
  box.append(header, content);
  const args = parse(raw);
  if (!output && args === undefined) {
    content.append(element('pre', raw));
    return box;
  }
  const toggle = element('button');
  toggle.type = 'button';
  header.append(toggle);
  const view = output ? outputView(args === undefined ? raw : args) : element('div', null, 'tool-params');
  if (!output) {
    const entries = args && typeof args === 'object' && !Array.isArray(args) ? Object.entries(args) : [['value', args]];
    for (const [key, value] of entries) view.append(parameter(key, value));
    if (!entries.length) view.append(element('small', 'No parameters'));
  }
  const source = element('pre', raw);
  function show(isRaw) {
    box.dataset.mode = isRaw ? 'raw' : 'view';
    toggle.textContent = isRaw ? 'View' : 'Raw';
    toggle.title = isRaw ? (output ? 'Show formatted output' : 'Show parameters') : (output ? 'Show original output' : 'Show original input');
    content.replaceChildren(isRaw ? source : view);
  }
  toggle.onclick = () => show(box.dataset.mode !== 'raw');
  show(previous?.dataset.mode === 'raw');
  return box;
}
