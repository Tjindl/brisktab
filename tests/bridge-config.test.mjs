/** A damaged ~/.brisktab/bridge.json (a partial write, a hand edit) is rebuilt, never used as is. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureBridgeConfig, privateDir } from '../server/protocol.mjs';

function withConfig(content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-cfg-'));
  const saved = { home: process.env.BRISKTAB_HOME, port: process.env.BRISKTAB_PORT, token: process.env.BRISKTAB_TOKEN };
  process.env.BRISKTAB_HOME = dir;
  delete process.env.BRISKTAB_PORT;
  delete process.env.BRISKTAB_TOKEN;
  try {
    if (content !== null) fs.writeFileSync(path.join(dir, 'bridge.json'), content);
    return fn(dir);
  } finally {
    for (const [k, v] of [['BRISKTAB_HOME', saved.home], ['BRISKTAB_PORT', saved.port], ['BRISKTAB_TOKEN', saved.token]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const STRONG = /^[0-9a-f]{48}$/;

test('a damaged bridge.json gets a valid port and a strong token', () => {
  for (const content of ['{"token":"abc', '', '{"token":42,"wsPort":"nope"}', '{"token":"short","wsPort":99999}', '{"wsPort":0}', '[]', 'null']) {
    withConfig(content, (dir) => {
      const cfg = ensureBridgeConfig();
      assert.equal(cfg.wsPort, 19229, content);
      assert.match(cfg.token, STRONG, content);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'bridge.json'), 'utf8')).token, cfg.token, 'the repaired file is saved');
    });
  }
});

test("a valid bridge.json is kept as it is, including a port the user chose", () => {
  const token = 'a'.repeat(48);
  withConfig(JSON.stringify({ token, wsPort: 19555 }), () => {
    const cfg = ensureBridgeConfig();
    assert.equal(cfg.token, token);
    assert.equal(cfg.wsPort, 19555);
  });
});

test('BRISKTAB_PORT is used only when it is a port', () => {
  withConfig(null, () => {
    process.env.BRISKTAB_PORT = '19556';
    assert.equal(ensureBridgeConfig().wsPort, 19556);
    process.env.BRISKTAB_PORT = '99999';
    assert.equal(ensureBridgeConfig().wsPort, 19556, 'an impossible port falls back to the saved one');
  });
});

test("the bridge's socket folder is used only if it is this user's own folder, closed to others", { skip: process.platform === 'win32' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-dir-'));
  try {
    const dir = path.join(tmp, 'sockets');
    assert.equal(privateDir(dir), dir);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    fs.chmodSync(dir, 0o755);
    privateDir(dir);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'closed to others again');
    // In /tmp anyone can make a folder or link first, under the name the bridge would use.
    fs.symlinkSync(dir, path.join(tmp, 'link'));
    assert.throws(() => privateDir(path.join(tmp, 'link')), /isn't a folder of this user's/);
    fs.writeFileSync(path.join(tmp, 'file'), '');
    assert.throws(() => privateDir(path.join(tmp, 'file')), /isn't a folder of this user's/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
