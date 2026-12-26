import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

/**
 * The server only listens on loopback, but a web page can still reach it through DNS rebinding
 * (its own domain re-pointed at 127.0.0.1), and would then read /health as same-origin. Such a
 * request carries the page's domain in Host, so only loopback names are served.
 */
export function isLoopbackHost(hostHeader) {
  const host = String(hostHeader || '').trim().toLowerCase();
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    // HTTP servers keep sockets half-open, so a peer that just closes its end (Chrome quitting)
    // would otherwise never produce 'close' and would look connected until the heartbeat noticed.
    socket.on('end', () => socket.end());
    socket.on('close', () => this._markClosed(1006, 'Socket closed'));
    socket.on('error', (err) => {
      this.emit('error', err);
      this._markClosed(1006, err.message);
    });
  }

  send(data) {
    if (this.closed || this.socket.destroyed) return false;
    const isStr = typeof data === 'string';
    const buf = isStr ? Buffer.from(data, 'utf8') : Buffer.from(data);
    this.socket.write(encodeFrame(isStr ? OPCODE.TEXT : OPCODE.BINARY, buf));
    return true;
  }

  sendJson(obj) {
    return this.send(JSON.stringify(obj));
  }

  ping(payload = '') {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame(OPCODE.PING, Buffer.from(payload)));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    if (!this.socket.destroyed) {
      try {
        this.socket.write(encodeFrame(OPCODE.CLOSE, payload));
      } catch {
        // ignore write errors during close
      }
      this.socket.end();
    }
    this._markClosed(code, reason);
  }

  _markClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const byte1 = this.buffer[0];
      const byte2 = this.buffer[1];
      const fin = (byte1 & 0x80) !== 0;
      const opcode = byte1 & 0x0f;
      const masked = (byte2 & 0x80) !== 0;
      let payloadLen = byte2 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > 64n * 1024n * 1024n) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalLen) return;

      let payload;
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        const raw = this.buffer.subarray(offset + 4, totalLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = raw[i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, totalLen));
      }

      this.buffer = this.buffer.subarray(totalLen);

      if (opcode === OPCODE.PING) {
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeFrame(OPCODE.PONG, payload));
        }
        this.emit('ping', payload);
        continue;
      }

      if (opcode === OPCODE.PONG) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === OPCODE.CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(code, reason);
        return;
      }

      if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
        if (fin) {
          this._dispatchMessage(opcode, payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
      } else if (opcode === OPCODE.CONTINUATION) {
        if (this.fragmentOpcode === null) continue;
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = null;
          this._dispatchMessage(op, full);
        }
      }
    }
  }

  _dispatchMessage(opcode, payload) {
    if (opcode === OPCODE.TEXT) {
      this.emit('message', payload.toString('utf8'), false);
    } else {
      this.emit('message', payload, true);
    }
  }
}

export class LocalWebSocketServer extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 19229, verifyClient = null, onHttpRequest = null } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.verifyClient = verifyClient;
    this.onHttpRequest = onHttpRequest;
    this.clients = new Set();

    this.httpServer = http.createServer((req, res) => {
      if (!isLoopbackHost(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }
      if (this.onHttpRequest) {
        this.onHttpRequest(req, res);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    this.httpServer.on('upgrade', (req, socket) => this._handleUpgrade(req, socket));
  }

  async listen() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off('error', onError);
        const addr = this.httpServer.address();
        this.port = typeof addr === 'object' && addr ? addr.port : this.port;
        resolve(addr);
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(this.port, this.host);
    });
  }

  async close() {
    for (const client of this.clients) {
      client.close(1001, 'Server shutting down');
      // A peer that never answers the close (Chrome busy or asleep) would keep the server from
      // closing: once the close frame is out, drop the connection.
      if (client.socket.writableFinished) client.socket.destroy();
      else client.socket.once('finish', () => client.socket.destroy());
    }
    this.clients.clear();
    return new Promise((resolve) => {
      this.httpServer.close(() => resolve());
    });
  }

  _handleUpgrade(req, socket) {
    if (!isLoopbackHost(req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (this.verifyClient) {
      const verdict = this.verifyClient(req);
      if (!verdict || verdict.ok === false) {
        const status = verdict?.status || 403;
        const msg = verdict?.message || 'Forbidden';
        socket.write(`HTTP/1.1 ${status} ${msg}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
    }

    const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ];
    socket.write(headers.join('\r\n'));

    const conn = new WebSocketConnection(socket, req);
    this.clients.add(conn);
    conn.on('close', () => this.clients.delete(conn));
    this.emit('connection', conn, req);
  }
}
