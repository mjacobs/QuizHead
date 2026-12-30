// Quick checks before the live game is updated: the page's script parses, and every file it needs exists.
import { existsSync, readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const page = readFileSync('index.html', 'utf8');
const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
if (!scripts.length) throw new Error('index.html has no script');
scripts.forEach(code => new Script(code, { filename: 'index.html' }));

const manifest = JSON.parse(readFileSync('manifest.webmanifest', 'utf8'));
const list = readFileSync('sw.js', 'utf8').match(/const FILES = (\[[^\]]*\])/)[1];
const needed = [
  ...manifest.icons.map(i => i.src),
  ...JSON.parse(list.replaceAll("'", '"')).filter(f => f !== './'),
  ...[...page.matchAll(/(?:href="|url\()((?:icons|fonts)\/[^")]+)/g)].map(m => m[1]),
];
const missing = needed.filter(f => !existsSync(f));
if (missing.length) throw new Error('Missing files: ' + missing.join(', '));
console.log(`OK: ${scripts.length} script, ${new Set(needed).size} files`);
