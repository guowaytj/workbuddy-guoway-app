#!/usr/bin/env node
/**
 * 果唯云客服应用（常驻服务）。
 *
 * 职责：把访客消息接进来，按 60s 窗口预算自动应答，并提供一个单端口的运维看板。
 * 与 connector/ 的分工：这里才是 7x24 跑着的“自动接客”那条链路，连接器只管人按需操作。
 *
 * 零依赖：Node 22 内置 WebSocket + fetch，无需 npm install 即可启动。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { loadConfig, loadEnvFile, describeConfig } from './lib/config.mjs';
import { createLogger } from './lib/logger.mjs';
import { BotApi } from './lib/bot-api.mjs';
import { BotSocket } from './lib/ws-client.mjs';
import { KeyedQueue } from './lib/queue.mjs';
import { createAgent } from './lib/agent.mjs';
import { createInbound } from './lib/inbound.mjs';
import { createSessionStore } from './lib/sessions.mjs';
import { maskId, normalizeTarget, pickInteger } from './lib/util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const startedAt = Date.now();

loadEnvFile();
const config = loadConfig();
const logger = createLogger({ level: config.logLevel });

const api = new BotApi({
  baseUrl: config.guoway.baseUrl,
  botId: config.guoway.botId,
  botSecret: config.guoway.botSecret,
  timeoutMs: config.guoway.timeoutMs,
  log: logger
});

const sessions = createSessionStore({ limit: config.sessions.limit });
const queue = new KeyedQueue({
  concurrency: config.behavior.maxConcurrency,
  maxPending: config.behavior.maxQueue
});
const agent = createAgent({ config, api, log: logger });

let lifecycle = 'starting';
let lastError = null;
let tenantInfo = null;

const inbound = createInbound({ config, api, agent, queue, sessions, logger });

const socket = new BotSocket({
  config,
  api,
  log: logger,
  onMessage: (data) => inbound.handle(data),
  onConnect: () => {
    lifecycle = 'ready';
    lastError = null;
    logger.info('Bot 已连接', { ws_url: config.guoway.wsUrl });
    api
      .ensureTenant()
      .then((tenant) => {
        tenantInfo = tenant;
        if (tenant?.tenant_name) logger.info('已加载企业资料', { tenant: tenant.tenant_name });
      })
      .catch(() => {});
  },
  onDisconnect: () => {
    if (lifecycle === 'blocked') return;
    lifecycle = 'recovering';
  },
  onAuthRevoked: () => {
    lifecycle = 'blocked';
    lastError = 'Bot 授权已被吊销（被禁用/删除/重置密钥）';
  },
  onBlocked: (reason) => {
    lifecycle = 'blocked';
    lastError = reason;
  }
});

const CONFIGURED = Boolean(config.guoway.botId && config.guoway.botSecret);
if (CONFIGURED) {
  socket.start().catch((err) => {
    lifecycle = 'blocked';
    lastError = err?.message || String(err);
    logger.error('Bot 客户端主循环异常退出', { error: lastError });
  });
} else {
  lifecycle = 'unconfigured';
  logger.error('缺少 GUOWAY_BOT_ID / GUOWAY_BOT_SECRET，服务已启动但不会连接果唯云');
}

// ---------------------------------------------------------------- HTTP 工具

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // 看板只会发一小段文本，超过 1MB 一律拒绝
    if (size > 1024 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

function adminAllowed(req) {
  if (!config.adminToken) return true;
  const provided = String(req.headers['x-admin-token'] || '');
  const expected = config.adminToken;
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

// 基础安全响应头：看板是同源单页应用，没有外部资源需求， CSP 收紧到
// self + 内联（单文件脚本/样式）； frame-ancestors 'none' 防点击劫持。
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};

function statusPayload() {
  return {
    ok: true,
    lifecycle,
    connected: socket.connected,
    lastError,
    startedAt,
    uptimeMs: Date.now() - startedAt,
    config: describeConfig(config),
    bot: {
      baseUrl: config.guoway.baseUrl,
      wsUrl: config.guoway.wsUrl,
      botId: maskId(config.guoway.botId),
      lastConnectedAt: socket.stats.lastConnectedAt,
      lastFrameAt: socket.stats.lastMessageAt
    },
    tenant: tenantInfo
      ? {
          name: tenantInfo.tenant_name || '',
          robot: tenantInfo.robot_name || '',
          serviceTime: tenantInfo.service_time || ''
        }
      : null,
    metrics: inbound.snapshot(),
    llm: { enabled: agent.llmEnabled, model: config.llm.model || null },
    reply: { budgetMs: config.reply.budgetMs, hardWindowMs: config.reply.hardWindowMs }
  };
}

// ---------------------------------------------------------------- 路由

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return true;
  }

  // 除 /healthz 外的所有 /api/* 统一鉴权：状态、会话列表、会话历史都含访客隐私，
  // 不能只保护写操作。未设置 ADMIN_TOKEN 时放行，保持本地开发体验。
  if (pathname.startsWith('/api/') && !adminAllowed(req)) {
    sendJson(res, 401, { ok: false, error: '缺少或错误的 X-Admin-Token' });
    return true;
  }

  if (pathname === '/api/status' && req.method === 'GET') {
    sendJson(res, 200, statusPayload());
    return true;
  }

  if (pathname === '/api/sessions' && req.method === 'GET') {
    const limit = pickInteger(url.searchParams.get('limit'), 50, 1, 200);
    sendJson(res, 200, { ok: true, sessions: sessions.list(limit) });
    return true;
  }

  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(messages|reply|transfer))?$/);
  if (sessionMatch) {
    let rawId;
    try {
      rawId = decodeURIComponent(sessionMatch[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: 'session id 编码非法' });
      return true;
    }
    const sessionId = normalizeTarget(rawId);
    const action = sessionMatch[2] || 'detail';

    if (action === 'detail' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, session: sessions.get(sessionId) });
      return true;
    }

    if (action === 'messages' && req.method === 'GET') {
      try {
        const data = await api.getMessages(sessionId, {
          page: pickInteger(url.searchParams.get('page'), 1, 1, 1000),
          pageSize: pickInteger(url.searchParams.get('page_size'), 20, 1, 50)
        });
        sendJson(res, 200, { ok: true, sessionId, total: data.total, messages: data.list });
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err?.message || '拉取会话历史失败' });
      }
      return true;
    }

    if (action === 'reply' && req.method === 'POST') {
      if (!adminAllowed(req)) {
        sendJson(res, 401, { ok: false, error: '缺少或错误的 X-Admin-Token' });
        return true;
      }
      try {
        const body = await readJson(req);
        const content = String(body.content ?? '').trim();
        if (!content) {
          sendJson(res, 400, { ok: false, error: 'content 不能为空' });
          return true;
        }
        if (content.length > 2000) {
          sendJson(res, 400, { ok: false, error: '单条消息不能超过 2000 字' });
          return true;
        }
        const result = await inbound.sendManual(sessionId, content);
        sendJson(res, 200, { ok: true, msgId: result?.msg_id ?? null, chunks: result?.chunks ?? 1 });
      } catch (err) {
        // 请求体/参数问题回 400，上游发送失败才是 502
        const status = /请求体|不能为空|超过/.test(err?.message || '') ? 400 : 502;
        sendJson(res, status, { ok: false, error: err?.message || '发送失败' });
      }
      return true;
    }

    if (action === 'transfer' && req.method === 'POST') {
      if (!adminAllowed(req)) {
        sendJson(res, 401, { ok: false, error: '缺少或错误的 X-Admin-Token' });
        return true;
      }
      try {
        await inbound.transferManual(sessionId, 'dashboard');
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err?.message || '转人工失败' });
      }
      return true;
    }
  }

  return false;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

async function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  // 只允许 public 目录内的文件。仅用 startsWith 会放过同名兄弟目录
  // （如 public-backup/），必须补上路径分隔符边界。
  const target = path.join(PUBLIC_DIR, relative);
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const content = await fs.readFile(target);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target)] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const server = http.createServer((req, res) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  // 不要用 Host 头做 URL base：畸形 Host（如 ":::" 或空值）会让 new URL 抛
  // TypeError 并打挂整个进程，属于远程 DoS。这里路径解析与 Host 无关。
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('bad request');
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  handleApi(req, res, url)
    .then((handled) => {
      if (!handled) {
        if (url.pathname === '/favicon.ico') {
          res.writeHead(204).end();
          return;
        }
        return serveStatic(req, res, url.pathname);
      }
      return undefined;
    })
    .catch((err) => {
      logger.error('HTTP 处理异常', { path: url.pathname, error: err?.message });
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err?.message || 'internal error' });
    });
});

// 非 loopback 监听且未设 ADMIN_TOKEN = 公网裸奔：任何人都能以客服身份发消息、
// 读会话隐私。商用部署拒绝这种配置启动，而不是只打一条 warn 日志。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
function isLoopbackHost(host) {
  const h = String(host || '').trim();
  return LOOPBACK_HOSTS.has(h) || h.startsWith('127.') || h === '[::1]';
}
if (!config.adminToken && !isLoopbackHost(config.host)) {
  logger.error('拒绝启动：绑定非回环地址必须设置 ADMIN_TOKEN（看板的发送/转人工/会话隐私接口无鉴权不可暴露）', {
    host: config.host,
    hint: '本地试用请设 HOST=127.0.0.1；对外部署必须配 ADMIN_TOKEN'
  });
  process.exit(1);
}

server.on('error', (err) => {
  // EADDRINUSE 等监听错误要有明确归因，不能落到 uncaughtException 里报“同步异常”
  logger.error('HTTP 服务监听失败', { code: err?.code, error: err?.message, host: config.host, port: config.port });
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  logger.info('果唯云客服应用已启动', {
    url: `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${port}`,
    port,
    configured: CONFIGURED,
    llm: agent.llmEnabled ? config.llm.model : '(未启用，仅知识库应答)',
    reply_budget_ms: config.reply.budgetMs,
    max_concurrency: config.behavior.maxConcurrency,
    admin_auth: Boolean(config.adminToken)
  });
  if (!config.adminToken) {
    logger.warn('未设置 ADMIN_TOKEN：当前仅限回环地址访问，切勿改绑公网/内网网卡');
  }
  if (!agent.llmEnabled) {
    logger.warn('未配置 LLM_BASE_URL/LLM_MODEL：知识库未命中时只会发兜底话术并转人工');
  }
});

// ---------------------------------------------------------------- 优雅退出

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('收到退出信号，开始关闭', { signal });
  inbound.dispose();
  try {
    await socket.stop();
  } catch {
    /* 忽略 */
  }
  server.close(() => {
    logger.info('服务已关闭');
    process.exit(0);
  });
  // 兜底：5s 内没关干净就强退
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => logger.error('未捕获的 Promise 拒绝', { error: String(err) }));
// 同步异常（例如某处 new URL 又用了外部输入）会直接结束进程且不留日志，
// 这里至少把栈打出来，再交给 systemd/pm2 拉起。
process.on('uncaughtException', (err) => {
  logger.error('未捕获的同步异常，进程即将退出', { error: err?.stack || String(err) });
  process.exit(1);
});

export { server, socket, inbound };
