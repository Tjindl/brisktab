import path from 'node:path';

/**
 * Where a test's bridge listens. Windows has no socket files (listening on a file path fails
 * with EACCES): a local server there uses a named pipe, as the bridge itself does
 * (getIpcPath in server/protocol.mjs). The pipe is named after the test's temporary folder,
 * so tests running at once never share one.
 */
export function testIpcPath(dir, name) {
  return process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-${name}` : path.join(dir, name);
}
