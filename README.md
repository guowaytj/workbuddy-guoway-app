# 果唯云客服 App for WorkBuddy

访客发消息 → 果唯云 WebSocket 推送 → 本服务在 60s 窗口内应答 → 发回访客。

这是真正「7x24 自动接客」的那一层，附带一个单端口运维看板。零第三方依赖，Node ≥ 22 直接跑。

> **和连接器的分工**
> 本仓库是**部署物**：一台服务器、单实例常驻，访客来消息自动应答。
> 配套的连接器是**独立的本地工具**（[workbuddy-guoway-connector](https://gitee.com/templi/workbuddy-guoway-connector)，MCP stdio，clone 后用 `node server.mjs` 直连，不走 npm），负责「人在 WorkBuddy 对话里查会话、回访客、转人工」，不建长连接、不自动接客。
> 一句话：**连接器让人操作果唯云，本服务让 AI 自己接客。**

## 处理链路

```
果唯云 Bot(WS)  ──notify──▶  ws-client.mjs
                                  │  bot_message_receive
                                  ▼
                            inbound.mjs  ──▶ 去重 / 阶段过滤 / 转人工词 / 注入拦截 / 限流
                                  │
                                  ▼
                         agent.mjs  知识库命中? ──是──▶ 标准答案（几百 ms 回完）
                                  │ 否
                                  ▼
                            LLM(OpenAI 兼容)  ──▶ 生成答案
                                  │ 失败 / 超预算
                                  ▼
                         兜底话术 + 转人工（避免和 60s 内置兜底形成双答案）
```

几个刻意的设计：

- **同会话串行**：`KeyedQueue` 按 `session_id` 排队，访客连发两条也不会乱序回复。
- **预算从消息到达起算**：排队时间同样消耗 60s，所以默认 45s 就发兜底，58.5s 是发送硬闸。
- **幂等**：`client_msg_id` 直接复用访客的 `msg_id`，重推/重试都不会给访客发两遍。
- **知识库优先于模型**：命中 FAQ 就直答，既快又不编。

## 快速开始

```bash
git clone git@gitee.com:templi/workbuddy-guoway-app.git
cd workbuddy-guoway-app
cp .env.example .env      # 填 GUOWAY_BOT_ID / GUOWAY_BOT_SECRET
# 本地试用：把 .env 里的 HOST 改成 127.0.0.1（对外部署则保留 0.0.0.0 并设置 ADMIN_TOKEN）
node server.mjs           # 打开 http://127.0.0.1:8787
```

不需要 `npm install`。凭证在果唯云管理后台 → 机器人设置里创建并启用 AI 机器人后获取。

**没有凭证也想先看效果**：

```bash
node demo.mjs             # 起 mock 果唯云 + 本服务，自动灌 4 条模拟消息
```

`demo.mjs` 会用 `test/mock-bot.mjs` 起一个假上游，只用演示凭证，不碰真实环境。

## 目录结构

```
.
├── server.mjs              HTTP 服务 + 依赖装配 + 优雅退出
├── demo.mjs               本地演示：mock 上游 + 本服务 + 模拟消息
├── lib/
│   ├── ws-client.mjs       WebSocket 长连接：认证握手 / 指数退避 / 互踢熔断
│   ├── inbound.mjs         入站处理：预算、去重、阶段过滤、幂等发送
│   ├── agent.mjs           知识库优先 → OpenAI 兼容模型兜底
│   ├── guard.mjs           转人工词 / 注入拦截 / 限流
│   ├── queue.mjs           会话级串行 + 全局并发
│   ├── sessions.mjs        会话台账（看板数据源）
│   ├── config.mjs          .env + 环境变量收敛
│   ├── logger.mjs          结构化日志（secret/token 脱敏）
│   ├── bot-api.mjs         Bot HTTP 协议（与连接器同一份实现）
│   └── util.mjs
├── public/index.html       运维看板（原生 JS，4s 轮询，无构建）
└── test/
    ├── app.test.mjs        21 项端到端
    ├── util.test.mjs        9 项工具函数单测
    └── mock-bot.mjs        手写 HTTP + WebSocket mock，无外部依赖
```

## 配置

全部走环境变量或 `.env`（与 `server.mjs` 同级），完整列表见 `.env.example`。核心几项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | 看板与 API 监听地址 |
| `GUOWAY_BOT_ID` / `GUOWAY_BOT_SECRET` | — | **必填**，机器人凭证 |
| `ADMIN_TOKEN` | 空 | 看板鉴权：绑定非回环地址（默认 `0.0.0.0`）时必填，否则服务拒绝启动 |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | 空 | OpenAI 兼容接口；不填则只靠知识库 |
| `REPLY_BUDGET_MS` | `45000` | 应答预算，必须 < 60000 |
| `TRANSFER_KEYWORDS` | `转人工,人工客服,找人工,人工` | 命中直接转接 |
| `TRANSFER_ON_TIMEOUT` | `1` | 答不上来是否转人工 |
| `MAX_CONCURRENCY` | `4` | 全局并发会话数 |
| `CONTEXT_MESSAGES` | `4` | 交给模型的历史条数，0 关闭 |

模型侧接任何 OpenAI 兼容服务即可，例如：

```bash
LLM_BASE_URL=https://api.deepseek.com/v1
LLM_MODEL=deepseek-chat
LLM_API_KEY=sk-xxx
```

## 看板

单端口，`GET /` 直接打开，4 秒轮询一次：

- 连接状态（自动接待中 / 重连中 / 已熔断 / 未配置凭证）与最近错误
- 指标：收到、已回复、超时降级、失败、转人工、拦截、去重、非机器人阶段
- 队列水位：活跃 / 排队 / 会话数
- 最近会话列表 → 点开看历史、手动回复、转人工

## HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 存活探针 |
| GET | `/api/status` | 运行状态 + 指标 |
| GET | `/api/sessions?limit=50` | 最近会话 |
| GET | `/api/sessions/:id` | 单个会话摘要 |
| GET | `/api/sessions/:id/messages?page=&page_size=` | 会话历史（透传 Bot 接口） |
| POST | `/api/sessions/:id/reply` | 手动回复，body `{content}` |
| POST | `/api/sessions/:id/transfer` | 转人工 |

设置了 `ADMIN_TOKEN` 时，**所有 `/api/*` 接口（含读接口）**都要求请求头 `X-Admin-Token`，`/healthz` 与静态页面除外。会话列表和历史里含访客姓名与聊天内容，只保护写操作等于对外公开客诉记录。

## 部署

### 前三条硬约束

1. **必须单实例**。服务端同一 Bot 只保留最新一条 WebSocket，多副本会互相踢下线（连续 5 次“连上即断”后本服务会熔断并停止重连）。**不要用多副本 / 自动扩缩容。**
2. **必须能长时间跑进程**：容器、云主机、物理机都行；Serverless 不适合。
3. **公网部署务必设 `ADMIN_TOKEN`**，否则服务会拒绝启动（防误配裸奔）：不设 token 时只允许 `HOST=127.0.0.1` 本地调试。看板顶部输入框填一次即可（存 localStorage）。

健康检查用 `/healthz`，别用 `/api/status`（后者依赖上游凭证，网络抖动会误杀）。

### systemd

```ini
[Unit]
Description=Guoway Customer Service App
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/workbuddy-guoway-app
ExecStart=/usr/bin/node server.mjs
EnvironmentFile=/opt/workbuddy-guoway-app/.env
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

服务内部已有指数退避重连，`Restart=always` 只兜底进程级崩溃。

### Windows（任务计划守护）

```powershell
# 当前用户注册：登录自启 + 每分钟看门狗，不限运行时长
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\setup-task.ps1
```

- `deploy\windows\start-app.cmd`：切到仓库根执行 `node server.mjs`，日志追加到 `logs\app.log`；`node` 不在 PATH 时，在脚本顶部把 `NODE_EXE` 改成 node.exe 的绝对路径
- 任务名默认 `GuowayApp`，可用 `-TaskName` 改名；健康检查端口默认 `8787`，可用 `-Port` 指定
- 以当前用户身份运行，不需要管理员权限
- 自愈靠「每分钟重复触发 + `MultipleInstances=IgnoreNew`」：进程活着时任务处于 Running，重复触发被忽略；进程退出后下一分钟的触发会重新拉起（实测 20 秒左右恢复）。任务计划的 `RestartCount`（失败重试）只在动作无法启动时生效，进程自己崩溃退出时不触发，所以不能只靠它
- 注意：只覆盖「进程退出」，进程卡死（端口在监听但不响应）不会触发重启

```powershell
Get-ScheduledTask -TaskName GuowayApp                         # 看状态
Stop-ScheduledTask  -TaskName GuowayApp                       # 停止
Start-ScheduledTask -TaskName GuowayApp                       # 启动
Unregister-ScheduledTask -TaskName GuowayApp -Confirm:$false  # 卸载自启
Get-Content logs\app.log -Tail 50                             # 看日志
```

- 默认「登录时启动」。要开机免登录启动，用管理员权限把触发器改成 `-AtStartup` 并以 SYSTEM 身份运行
- 日志单文件追加，长期运行注意定期清理，或把 `LOG_LEVEL` 调成 `warn`
- 改完 `.env` 后 `Stop-ScheduledTask` + `Start-ScheduledTask` 即生效

## 测试

```bash
node --test test/*.test.mjs
```

`node --test test/*.test.mjs` 共 30 项：21 项端到端用例 + 9 项工具函数单测，覆盖：知识库命中、模型兜底、问候秒回、转人工、非机器人阶段过滤、注入拦截、重复推送去重、会话路由，以及读接口鉴权、畸形 Host 不断线、队列上限、安全响应头等回归项。全部基于 `test/mock-bot.mjs`（手写 HTTP + WebSocket mock），不需要真实凭证和网络。

## 排错

| 现象 | 排查方向 |
|---|---|
| 看板显示「未配置凭证」 | `.env` 没被读到，或变量名拼错；`loadEnvFile` 只读与 `server.mjs` 同级的 `.env` |
| 反复 401 重试 | Bot ID/Secret 不匹配，或 Bot 未启用 |
| 显示「已熔断」 | 多实例抢同一 Bot，或密钥被重置；修复后重启 |
| 访客说“没收到回复” | 看「超时降级」计数；多为模型响应慢于预算，缩短上下文或换更快的模型 |
| 回复变成两条 | 预算设置过接近 60s，撞上服务端内置兜底；把 `REPLY_BUDGET_MS` 压到 40s 以内 |
| 日志里会话 ID 只有首尾 4 位 | 正常行为，日志脱敏设计 |

## License

[MIT](./LICENSE) © 2026 guoway.net

