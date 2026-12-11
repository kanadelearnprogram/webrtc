# R3 ① push 信令（Durable Object + WebSocket Hibernation）— 设计 / 实测 / 回退

## 0. 结论摘要

- 实现：新增 `src/server/room-do.ts`（每房间一个 Durable Object，WebSocket Hibernation API），create/join 仍走 HTTP+D1 保持成员态/令牌语义不变；配对、offer/answer/ICE、peer-disconnected 全部由 DO **立即推送**，relay 路径无轮询、无 D1 往返。`src/server/worker.ts` 增加 `/api/webrtc/rooms/<code>/ws?token=` 路由（先按与 HTTP 相同的令牌/房间/关闭语义校验，再转发给 DO），leave 通过 `ctx.waitUntil` 通知 DO 关闭在线 socket。`src/client/signaling.ts` 新增 `openSitesSignaling`：sites 模式优先 WS push，socket 建立失败/超时（1.5s）/配对前关闭时透明回退到 round-2 HTTP 长轮询；`src/client/link.ts` 改用它。
- 实测（wrangler 4.166.0 `dev --local`，workerd + 本地 D1；N=16 并发，warmup 2s + measure 8s × 3 reps 中位数，loadgen 独立 Node 进程）:
  - 握手 P50: 长轮询 89.51ms → push **54.80ms（-38.8%）**；P99: 157.95 → **152.60ms（-3.4%）**；HTTP 请求/握手 8 → 4（-50%）、另加 2 条 WS。0 错误（2786 次 push 握手 / 3115 次长轮询握手）。
  - push 分解（P50/P99）: receiver POST /join（D1 写）21.53/78.08ms；join 响应→receiver WS 升级 17.85/59.41ms；**纯 push 中继（paired→offer→answer）12.85/57.37ms**。本地实测地板由 join 的 HTTP+D1 写与 WS 升级/本地 workerd 代理开销构成，信令本身已不是瓶颈。
- 浏览器端 2 页真实加密传输（1 MiB，Playwright + 本地 wrangler workerd）已走 push 路径跑通，WS 被拦截时回退长轮询也跑通。
- 目标“端到端 <10ms”本地未达成，已给出分解与解释：本轮不改 create/join 的 HTTP+D1 语义，因此 join POST 本身（D1 写 + Worker/本地代理）就占了约 40% 时间；纯 push 中继在轻载 smoke（C=4）时总握手 P50 20.5ms、P99 168ms（含 join+升级）。生产环境该地板需用真实 Workers/D1 复测。

## 1. 设计

- **房间对象**：`RoomDurableObject`（`idFromName(roomId)`）。状态：`meta = { code, expiresAt, closed, signals }` 存 DO storage；TTL `setAlarm(expiresAt)` 到期广播 peer-disconnected 并清空 storage。WebSocket 用 Hibernation：`state.acceptWebSocket(server, [role])` + `serializeAttachment({role})`，运行时回调 `webSocketMessage/webSocketClose/webSocketError` 在 isolate 被驱逐后按需唤醒，空闲房间不占常驻 CPU。
- **配对**：每侧连接时按 tag 检查 sender/receiver 是否都在线；第二方连上即向双方推送 `{type:'paired'}`。等待方不再轮询。
- **relay**：`webSocketMessage` 用 `src/shared/protocol.ts` 的 `readSignalRequest` 校验（类型/长度上限/角色规则与 HTTP relay 一致：offer 仅 sender、answer 仅 receiver、ICE 双方），随后直接转发给对端 socket；线格式（`{type,sdp}` / `{type,candidate}`）与 v1 相同。MAX_SIGNALS(256) 语义保留（DO 内计数）。
- **鉴权**：`/ws` 由 Worker 用与 HTTP 相同的 `x-webrtc-room-token`→SHA-256→D1 房间行校验（过期/关闭/成员身份），再把 role/roomId 通过内部 header 传给 DO；DO 不可从公网直达，等价于 HTTP 语义。
- **关闭/断线**：`webSocketClose` 向对端推 `{type:'peer-disconnected'}`；HTTP `POST .../leave` 成功后 Worker `waitUntil(notifyRoomClosed)` 唤醒 DO 广播并关闭在线 socket；TTL alarm 兜底。
- **客户端**：sites 模式 `openSitesSignaling`：create/join 成功后立即 WS 升级；`paired`/relay/`peer-disconnected` 事件与 HTTP 路径完全同构喂给 `link.ts`。失败回退：`error`/`close`（未配对）或 1.5s 未 open → 用已持有的 member 直接 `startHttpPolling`（长轮询，不重新 create/join），事件继续；已配对后的 socket 异常按 v1 WS 语义上报失败（不回退，避免重复投递 offer/answer）。`stopPolling()` 仍只停止轮询（push socket 保持，用于 peer-disconnected），`close()` 关闭 socket + HTTP leave。

## 2. 实测（A/B 同条件）

| 指标 | 长轮询 baseline | DO WS push | Δ |
|---|---:|---:|---:|
| 握手 P50 | 89.51 ms | 54.80 ms | -38.8% |
| 握手 P90 | 123.80 ms | 86.74 ms | — |
| 握手 P99 | 157.95 ms | 152.60 ms | -3.4% |
| 握手 P999 | 165.59 ms | 213.36 ms | — |
| HTTP 请求/握手 | 8 | 4 | -50% |
| WS 连接/握手 | 0 | 2 | — |
| 样本（3 reps） | 3115 | 2786 | — |
| 错误 | 0 | 0 | — |

push 分解（3 reps 中位数）:

| 阶段 | P50 | P99 |
|---|---:|---:|
| receiver POST /join（Worker + D1 写令牌摘要） | 21.53 ms | 78.08 ms |
| join 响应 → receiver WS 升级完成 | 17.85 ms | 59.41 ms |
| 纯 push 中继 paired→offer→answer | 12.85 ms | 57.37 ms |

条件：wrangler 4.166.0 `dev --local`（workerd + 本地 D1 SQLite），N=16 并发，warmup 2s + measure 8s × 3 reps；loadavg [见 results/summary.json]（共享 12 核机器，同期其他 agent 压测，首 rep loadavg 偏高）。长轮询与 push 用同一 harness、同一部署、相邻时段。算式/原始数据见 `bench/push/results/raw/*.json` 与 `results/summary.json`。

## 3. 回退与兼容

- 旧部署（无 `/ws` 路由/DO）：WS 升级 404 或 1.5s 超时 → 客户端回退长轮询，create/join 已成功所以不重复建/加入；事件顺序由长轮询 cursor 保证。
- 旧客户端（round-2 长轮询/700ms 轮询）：仍走原有 HTTP `/signals` 路径，服务端未改其语义（`http-signaling.ts` 未改动）。
- HTTP 路径回归：`tests/sites/signaling.spec.ts` 第一个测试（D1 原子占位/成员权限/游标分页/leave）保持原样并通过。

## 4. 验证

- `npx tsc --noEmit` PASS；`npx vitest run tests/unit` 24/24 PASS；`npm run build` PASS；`npm run build:sites` PASS。
- `npx playwright test --config playwright.sites.config.ts`：**3/3 PASS**（7.2s）——① HTTP API 语义不变；② 浏览器 2 页 1 MiB 加密传输走 DO WS push（断言两条 `/ws?token=` socket、offer/answer 帧、无 HTTP relay POST），SHA-256 校验一致；③ 拦截全部 WS 升级（模拟旧部署）后客户端回退 HTTP 长轮询，64 KiB 传输与 SHA-256 校验仍一致（断言出现 `wait=` 长轮询 GET）。
- 2-peer DO WS 握手：`bench/push/harness.mjs --mode push` 用真实 ws 客户端 + fetch 完成 create→join→双 WS→paired→offer→answer，3 reps × N=16 全部 0 错误。

## 5. 复现

```sh
cd /Users/kanade/proj/webrtc-r3-push
npm run build:sites
npx --yes --package=wrangler@4.166.0 -- wrangler d1 migrations apply DB --local --config wrangler.sites.jsonc --persist-to .wrangler/sites-e2e
npx --yes --package=wrangler@4.166.0 -- wrangler dev --local --config wrangler.sites.jsonc --ip 127.0.0.1 --port 43179 --persist-to .wrangler/sites-e2e &
node bench/push/harness.mjs --mode push --concurrency 16 --warmup 2 --measure 8 --out bench/push/results/raw/push-rep1.json
node bench/push/harness.mjs --mode longpoll --concurrency 16 --warmup 2 --measure 8 --out bench/push/results/raw/longpoll-rep1.json
node bench/push/aggregate.mjs
npx playwright test --config playwright.sites.config.ts
```

## 6. 未验证 / 残余风险

- 真实生产 Workers/D1 未测：本地 workerd 的 WS 升级/D1 延迟不代表生产（生产 D1 每次往返 ms 级、Worker 冷启动几十 ms）。目标 <10ms 需要在 staging 复测，且 create/join 的 D1 写是当前地板的一部分。
- Hibernation 驱逐后的内存计数（signals 计数、meta 缓存）会从 storage/0 恢复，MAX_SIGNALS 计数在极长连接/驱逐边界可能不精确（消息不缓存，不影响中继正确性）。
- 同一房间重复 WS 连接（刷新/重连）会同时保留多个同角色 socket：relay 会广播给所有同角色 socket，重复连接可能收到重复事件；客户端当前不会主动重连（失败即回退/上报），但生产建议按 role 去重或踢旧连接。
- DO 单房间吞吐上限与全局 DO/Worker 配额未测；本地未做长时间 soak。

