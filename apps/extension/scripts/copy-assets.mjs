import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const src = join(__dirname, '..', 'src');
const dist = join(__dirname, '..', 'dist');

async function copy(from, to) {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}

// chrome.scripting.executeScript evaluates injected files as classic scripts.
const contentScript = await readFile(join(dist, 'content', 'content-script.js'), 'utf8');
if (/^\s*(?:import|export)\b/m.test(contentScript)) {
  throw new Error('content-script.js must not contain ESM import/export syntax');
}

// Copy manifest
await copy(join(src, 'manifest.json'), join(dist, 'manifest.json'));

// Copy HTML files
await copy(join(src, 'offscreen', 'offscreen.html'), join(dist, 'offscreen', 'offscreen.html'));
await copy(join(src, 'popup', 'popup.html'), join(dist, 'popup', 'popup.html'));

// Copy icons if they exist
try {
  const icons = await readdir(join(src, 'icons'));
  for (const icon of icons) {
    await copy(join(src, 'icons', icon), join(dist, 'icons', icon));
  }
} catch {
  // No icons yet — that's fine for development.
}

console.log('Extension assets copied to dist/');
