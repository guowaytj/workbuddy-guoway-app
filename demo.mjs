/**
 * 本地演示：起一个 mock 果唯云服务 + 真实的应用进程，并灌入几条模拟会话，
 * 方便在没有正式 Bot 凭证时先把看板和应答链路跑通。
 *
 *   node demo.mjs                 看板 http://127.0.0.1:8787
 *   DEMO_PORT=9000 node demo.mjs
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockBot } from './test/mock-bot.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.DEMO_PORT || '8787';

const mock = createMockBot({
  botId: 'bot_demo',
  botSecret: 'secret_demo',
  llmReply: '支持私有化部署，需要根据坐席数量和部署环境评估，我让售前同事联系您。'
});
const endpoints = await mock.listen();

const child = spawn(process.execPath, [path.join(__dirname, 'server.mjs')], {
  cwd: __dirname,
  env: {
    ...process.env,
    PORT,
    HOST: '127.0.0.1',
    GUOWAY_BASE_URL: endpoints.baseUrl,
    GUOWAY_WS_URL: endpoints.wsUrl,
    GUOWAY_BOT_ID: 'bot_demo',
    GUOWAY_BOT_SECRET: 'secret_demo',
    LLM_BASE_URL: endpoints.llmBaseUrl,
    LLM_MODEL: 'demo-model',
    LLM_API_KEY: 'sk-demo',
    LOG_LEVEL: process.env.LOG_LEVEL || 'info'
  },
  stdio: 'inherit'
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const script = [
  { session: 'sx_demo_zhang', name: '张伟', text: '你好' },
  { session: 'sx_demo_zhang', name: '张伟', text: '你们怎么收费？' },
  { session: 'sx_demo_li', name: '李娜', text: '支持私有化部署吗' },
  { session: 'sx_demo_wang', name: '王强', text: '订单扣了两次款，我要转人工' }
];

let seq = 0;
await sleep(1800);
for (const item of script) {
  seq += 1;
  mock.pushMessage({
    msg_id: `demo_${seq}`,
    session_id: item.session,
    content: item.text,
    msg_type: 1,
    serve_status: 0,
    serve_type: 0,
    visitor_name: item.name,
    visitor_id: `v_${item.session}`,
    send_time: new Date().toISOString()
  });
  await sleep(700);
}

process.stdout.write(`\n演示环境已就绪：http://127.0.0.1:${PORT}\n按 Ctrl+C 结束。\n`);

async function shutdown() {
  child.kill();
  await mock.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
