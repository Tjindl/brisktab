/**
 * Local-filesystem steps that must happen on the Node side (the extension can't read or write
 * the user's disk): reading files for upload_file and saving exported GIF recordings.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  md: 'text/markdown',
  zip: 'application/zip',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeFor(file) {
  return MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';
}

export function expandHome(p) {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Read local files into the { name, type, base64 } shape the extension's upload expects. */
export async function readFilesForUpload(paths, { baseDir = process.cwd() } = {}) {
  const files = [];
  let total = 0;
  for (const raw of paths) {
    const abs = path.resolve(baseDir, expandHome(String(raw)));
    let buf;
    try {
      buf = await fs.readFile(abs);
    } catch (err) {
      throw new Error(`Cannot read "${raw}": ${err.code === 'ENOENT' ? 'file not found' : err.message}`);
    }
    total += buf.length;
    if (total > MAX_UPLOAD_BYTES) {
      throw new Error(`Upload too large (${Math.round(total / 1048576)} MB > ${MAX_UPLOAD_BYTES / 1048576} MB limit)`);
    }
    files.push({ name: path.basename(abs), type: mimeFor(abs), base64: buf.toString('base64') });
  }
  return files;
}

/** Where to save a GIF when the agent gives no path: ~/Downloads if it exists, else the OS temp dir. */
export async function defaultGifPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const downloads = path.join(os.homedir(), 'Downloads');
  const dir = await fs
    .stat(downloads)
    .then((s) => (s.isDirectory() ? downloads : os.tmpdir()))
    .catch(() => os.tmpdir());
  return path.join(dir, `brisktab-recording-${stamp}.gif`);
}

export async function saveGif(base64, requestedPath, { baseDir = process.cwd() } = {}) {
  let out = requestedPath ? path.resolve(baseDir, expandHome(String(requestedPath))) : await defaultGifPath();
  if (!out.toLowerCase().endsWith('.gif')) out += '.gif';
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, Buffer.from(base64, 'base64'));
  return out;
}
