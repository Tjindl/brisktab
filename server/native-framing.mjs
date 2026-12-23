/**
 * Chrome Native Messaging framing utilities.
 * Chrome sends/receives messages prefixed by a 32-bit unsigned little-endian
 * byte length header followed by UTF-8 encoded JSON.
 * Maximum message size from native host to Chrome is 1 MiB (1048576 bytes).
 */

export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;

export function encodeNativeMessage(payload) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = Buffer.from(json, 'utf8');
  if (body.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw new Error(
      `Native message exceeds 1 MiB limit (${body.length} bytes). Consider chunking or WebSocket transport.`
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class NativeMessageDecoder {
  constructor(onMessage, onError = null) {
    this.onMessage = onMessage;
    this.onError = onError;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length === 0) {
        this.buffer = this.buffer.subarray(4);
        continue;
      }
      if (length > 64 * 1024 * 1024) {
        const err = new Error(`Invalid native message length: ${length}`);
        this.buffer = Buffer.alloc(0);
        if (this.onError) this.onError(err);
        return;
      }
      if (this.buffer.length < 4 + length) {
        break;
      }

      const raw = this.buffer.subarray(4, 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);

      try {
        const parsed = JSON.parse(raw);
        this.onMessage(parsed);
      } catch (err) {
        if (this.onError) this.onError(err);
      }
    }
  }
}
