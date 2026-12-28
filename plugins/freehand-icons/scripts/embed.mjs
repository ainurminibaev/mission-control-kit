// Установщик и обёртка (plugins/freehand-acp) едут внутри плагина: на другую машину BB
// доставляет только host.js. `--check` — встроенная копия совпадает с исходниками.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = fileURLToPath(new URL('..', import.meta.url)), root = join(here, '..', 'freehand-acp');
const walk = dir => readdirSync(join(root, dir), { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
const files = ['install.py', 'freehand_acp_shim.py', 'freehand_web.py', ...walk('assets'), ...walk('skills')].sort();
const text = `// Собрано scripts/embed.mjs из plugins/freehand-acp. Не править руками.\nexport const files: Record<string, string> = ${JSON.stringify(Object.fromEntries(files.map(f => [f, readFileSync(join(root, f), 'utf8')])), null, 1)};\n`;
const out = join(here, 'component.generated.ts');
if (!process.argv.includes('--check')) writeFileSync(out, text);
else if (readFileSync(out, 'utf8') !== text) { console.error('component.generated.ts устарел: npm run embed'); process.exit(1); }
