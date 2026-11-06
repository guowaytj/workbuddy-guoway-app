/**
 * 果唯云 Bot 协议的本地 mock（HTTP + 手写 WebSocket 服务端），供两个组件做端到端测试。
 * 不依赖任何第三方包，避免测试必须先 npm install。
 *
 * 严格按服务端真实约定实现：
 *   - 响应统一 { code, message, data }
 *   - WebSocket 首帧必须是 GET /api/v1/bot/ping + 合法 Bearer + X-Request-ID(UUID)
 *   - 后续通知帧 { type: 'notify', event: 'bot_message_receive', data }
 */
import http from 'node:http';
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function createMockBot({
  botId = 'bot_test',
  botSecret = 'secret_test',
  online = true,
  llmReply = '这是来自 mock 模型的回答。'
} = {}) {
  const state = {
    tokens: new Set(),
    messages: [],
    transfers: [],
    sessionMessages: new Map(),
    sockets: new Set(),
    llmCalls: [],
    unauthorized: 0
  };

  function json(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(text);
  }

  function ok(res, data) {
    json(res, 200, { code: 0, message: 'ok', data });
  }

  function authorized(req) {
    const header = String(req.headers.authorization || '');
    const token = header.replace(/^Bearer\s+/i, '');
    return token && state.tokens.has(token);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    if (path === '/api/v1/bot/token' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.bot_id !== botId || body.bot_secret !== botSecret) {
        return json(res, 401, { code: 401, message: 'invalid bot credentials' });
      }
      const token = `tk_${crypto.randomUUID()}`;
      state.tokens.add(token);
      return ok(res, { token, expires_in: 7200 });
    }

    if (path.startsWith('/api/v1/bot/')) {
      if (!authorized(req)) {
        state.unauthorized += 1;
        return json(res, 401, { code: 401, message: 'unauthorized' });
      }
    }

    if (path === '/api/v1/bot/ping') {
      return ok(res, { online, bot_id: botId, server_time: new Date().toISOString() });
    }

    if (path === '/api/v1/bot/tenant') {
      return ok(res, {
        tenant_id: 't_1001',
        tenant_name: '果唯云科技有限公司',
        robot_name: '小唯',
        welcome_message: '您好，我是小唯，很高兴为您服务。',
        service_time: '工作日 09:00-18:00'
      });
    }

    if (path === '/api/v1/bot/knowledge/search') {
      const q = String(url.searchParams.get('q') || '');
      if (q.includes('价格') || q.includes('收费')) {
        return ok(res, {
          matched: true,
          match_type: 'keyword',
          faq: { id: 1, question: '怎么收费', answer: '基础版 999 元/年，专业版 2999 元/年。' }
        });
      }
      return ok(res, { matched: false });
    }

    if (path === '/api/v1/bot/messages' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.session_id || !String(body.content || '').trim()) {
        return json(res, 400, { code: 400, message: 'session_id/content required' });
      }
      const msgId = `m_${state.messages.length + 1}`;
      state.messages.push({ ...body, msg_id: msgId, at: Date.now() });
      return ok(res, { msg_id: msgId, session_id: body.session_id });
    }

    const sessionMatch = path.match(/^\/api\/v1\/bot\/sessions\/([^/]+)\/(messages|transfer)$/);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2];
      if (action === 'transfer' && req.method === 'POST') {
        state.transfers.push({ session_id: sessionId, at: Date.now() });
        return ok(res, { session_id: sessionId, serve_status: 1 });
      }
      if (action === 'messages' && req.method === 'GET') {
        const page = Number(url.searchParams.get('page') || 1);
        const pageSize = Number(url.searchParams.get('page_size') || 20);
        const all = state.sessionMessages.get(sessionId) || [
          { msg_id: 'v1', sender: 'visitor', content: '你好，我想咨询一下价格', send_time: new Date().toISOString() }
        ];
        return ok(res, { list: all.slice((page - 1) * pageSize, page * pageSize), total: all.length });
      }
    }

    if (path === '/llm/chat/completions' && req.method === 'POST') {
      const body = await readBody(req);
      state.llmCalls.push(body);
      return json(res, 200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: llmReply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      });
    }

    return json(res, 404, { code: 404, message: 'not found' });
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => json(res, 500, { code: 500, message: 'mock error' }));
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    state.sockets.add(socket);

    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const { frames, rest } = decodeFrames(buffered);
      buffered = rest;
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          try {
            socket.write(encodeFrame('', 0x8));
          } catch {
            /* 忽略 */
          }
          socket.destroy();
          state.sockets.delete(socket);
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeFrame(frame.payload, 0xa));
          continue;
        }
        if (frame.opcode !== 0x1) continue;
        let msg;
        try {
          msg = JSON.parse(frame.payload.toString('utf8'));
        } catch {
          continue;
        }
        const reqId = msg?.headers?.['X-Request-ID'];
        const token = String(msg?.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
        const valid =
          msg?.method === 'GET' &&
          msg?.path === '/api/v1/bot/ping' &&
          state.tokens.has(token) &&
          /^[0-9a-f-]{36}$/i.test(String(reqId || ''));
        socket.write(
          encodeFrame(
            JSON.stringify({
              type: 'resp',
              headers: {
                'X-Request-ID': reqId,
                'X-Code': valid ? 0 : 401,
                'X-Msg': valid ? 'ok' : 'invalid token or request id'
              }
            })
          )
        );
      }
    });

    socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', () => state.sockets.delete(socket));
  });

  return {
    state,
    server,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      return {
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}/ws`,
        llmBaseUrl: `http://127.0.0.1:${port}/llm`
      };
    },
    /** 模拟服务端推送一条访客消息（同步计入会话历史，贴近真实：送达时已入库） */
    pushMessage(data) {
      const sid = String(data.session_id || '');
      if (sid) {
        const list = state.sessionMessages.get(sid) || [];
        list.push({
          msg_id: data.msg_id,
          sender: 'visitor',
          content: String(data.content || ''),
          send_time: data.send_time || new Date().toISOString()
        });
        state.sessionMessages.set(sid, list);
      }
      const frame = encodeFrame(
        JSON.stringify({ type: 'notify', event: 'bot_message_receive', data })
      );
      for (const socket of state.sockets) {
        try {
          socket.write(frame);
        } catch {
          /* 忽略 */
        }
      }
    },
    pushEvent(event, data) {
      const frame = encodeFrame(JSON.stringify({ type: 'notify', event, data }));
      for (const socket of state.sockets) {
        try {
          socket.write(frame);
        } catch {
          /* 忽略 */
        }
      }
    },
    async close() {
      for (const socket of state.sockets) socket.destroy();
      state.sockets.clear();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function decodeFrames(buf) {
  const frames = [];
  let offset = 0;
  while (true) {
    if (buf.length - offset < 2) break;
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = offset + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    let mask;
    if (masked) {
      if (buf.length - p < 4) break;
      mask = buf.subarray(p, p + 4);
      p += 4;
    }
    if (buf.length - p < len) break;
    const payload = Buffer.from(buf.subarray(p, p + len));
    if (masked) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    frames.push({ opcode, payload });
    offset = p + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

function encodeFrame(payload, opcode = 0x1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}
