// Static check: every named import resolves to a named export in the target module.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.cwd(), 'js');
const files = readdirSync(dir).filter((f) => /\.m?js$/.test(f));
const exportsOf = new Map();

for (const f of files) {
  const src = readFileSync(join(dir, f), 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s+(?:const|let|var)\s+([A-Za-z0-9_$]+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const t = part.trim();
      if (!t) continue;
      names.add((t.split(/\s+as\s+/)[1] || t).trim());
    }
  }
  exportsOf.set(f, names);
}

let bad = 0;
for (const f of files) {
  const src = readFileSync(join(dir, f), 'utf8');
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/([^']+)'/gs)) {
    const target = m[2];
    if (!exportsOf.has(target)) { console.log(`${f}: unknown module ./${target}`); bad++; continue; }
    for (const part of m[1].split(',')) {
      const t = part.trim();
      if (!t) continue;
      const name = t.split(/\s+as\s+/)[0].trim();
      if (!exportsOf.get(target).has(name)) { console.log(`${f}: imports '${name}' from ./${target} — not exported`); bad++; }
    }
  }
}
console.log(bad ? `${bad} problem(s)` : 'all imports resolve');
