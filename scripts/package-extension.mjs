#!/usr/bin/env node
/**
 * Builds the Chrome Web Store upload: dist/brisktab-extension-<version>.zip.
 * Fails if extension/manifest.json and package.json disagree on the version.
 * Uses the system `zip` (preinstalled on macOS and most Linux) to stay dependency-free.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));

if (pkg.version !== manifest.version) {
  console.error(`Version mismatch: package.json ${pkg.version} vs extension/manifest.json ${manifest.version}`);
  process.exit(1);
}
if (manifest.description.length > 132) {
  console.error(`Manifest description is ${manifest.description.length} chars; the Chrome Web Store allows 132.`);
  process.exit(1);
}

const out = path.join(root, 'dist', `brisktab-extension-${pkg.version}.zip`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(out, { force: true });
execFileSync('zip', ['-r', '-X', '-q', out, '.', '-x', '*.DS_Store'], { cwd: path.join(root, 'extension'), stdio: 'inherit' });
console.log(`Built ${path.relative(root, out)} (${(fs.statSync(out).size / 1024).toFixed(1)} KB)`);
