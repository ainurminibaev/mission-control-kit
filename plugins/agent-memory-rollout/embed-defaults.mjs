import { readFile, writeFile } from 'node:fs/promises';

// The host artifact travels by itself. Bundle the same script used by the local CLI.
const source = await readFile(new URL('./defaults.py', import.meta.url), 'utf8');
await writeFile(new URL('./defaults-source.ts', import.meta.url), 'export default ' + JSON.stringify(source) + ';\n');
