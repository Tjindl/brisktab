import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeNativeMessage, NativeMessageDecoder, MAX_NATIVE_MESSAGE_BYTES } from '../server/native-framing.mjs';

test('NativeMessageDecoder handles chunked streams, multiple messages, and UTF-8', () => {
  const received = [];
  const decoder = new NativeMessageDecoder((msg) => received.push(msg));

  const m1 = { type: 'ping', text: 'hello 🚀 brisktab' };
  const m2 = { type: 'tool_request', id: 'req_1', args: { query: 'test' } };

  const combined = Buffer.concat([encodeNativeMessage(m1), encodeNativeMessage(m2)]);

  // Feed in tiny odd-sized byte slices to exercise partial header & partial body buffering
  for (let i = 0; i < combined.length; i += 3) {
    decoder.push(combined.subarray(i, i + 3));
  }

  assert.equal(received.length, 2);
  assert.deepEqual(received[0], m1);
  assert.deepEqual(received[1], m2);
});

test('encodeNativeMessage enforces Chrome 1 MiB outbound limit', () => {
  const huge = { data: 'x'.repeat(MAX_NATIVE_MESSAGE_BYTES + 10) };
  assert.throws(() => encodeNativeMessage(huge), /exceeds 1 MiB/);
});
