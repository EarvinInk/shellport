#!/usr/bin/env node
// Builds src/lib/commandDescriptions.json (one line per command, shown by
// command suggestions) from a tldr-pages release:
//
//   https://github.com/tldr-pages/tldr/releases  ->  tldr-pages.en.zip, unpacked
//   node dev/command-descriptions.mjs <unpacked folder> <version>
//
// tldr-pages is licensed under CC BY 4.0; keep the credit in
// dev/third-party-licenses.mjs in step with the version used here.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [dir, version] = process.argv.slice(2);
if (!dir || !version) throw new Error('usage: command-descriptions.mjs <folder> <version>');
const out = {};
for (const platform of ['common', 'linux']) {
  for (const f of readdirSync(join(dir, platform)).sort()) {
    const text = readFileSync(join(dir, platform, f), 'utf8');
    const name = text.match(/^# (.+)$/m)?.[1].trim();
    // Subcommand pages ("git commit") aren't command names.
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(name)) continue;
    const line = text.match(/^> (.+)$/m)?.[1].replace(/`/g, '').replace(/\.$/, '').trim();
    if (line) out[name] = line.length > 100 ? line.slice(0, 99).trimEnd() + '…' : line;
  }
}
const names = Object.keys(out).sort();
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const body = names.map((n) => `${JSON.stringify(n)}:${JSON.stringify(out[n])}`).join(',\n');
writeFileSync(join(root, 'src/lib/commandDescriptions.json'), `{\n${body}\n}\n`);
console.log(`${names.length} commands from tldr-pages ${version}`);
