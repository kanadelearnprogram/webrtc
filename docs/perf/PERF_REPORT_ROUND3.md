# 第三轮：代码收尾（④ 默认开启 / ②③ 集群加固 / ① 真推送）

- 分支：`perf/r3/integration`（每个 subagent 独立分支 → Lead `--no-ff` 合并）
- 基线：第二轮集成分支 `perf/r2/integration` @ 5649e78
- 三个 feature 分支：
  | 分支 | 负责人 | commit | 内容 |
  | --- | --- | --- | --- |
  | perf/r3/worker-fix | offload | c4bfb21 | hash-worker “hang” 根因（bench 泄漏）+ 产品加固 + Chromium e2e → 默认开启 |
  | perf/r3/cluster | scale | f805174 | 多路由器 tier（reusePort/distributor 自动降级）+ 故障转移 + 60s soak |
  | perf/r3/push-do | longpoll | ac66d3b | Durable Object + WebSocket Hibernation 真推送信令（保留长轮询回退） |
- 环境：macOS Apple Silicon 12 核 / 16 GiB，Node v26.10.0；共享机器（loadavg 逐 rep 记录）
- 约束：默认行为不回归；wire/业务语义不变；新增能力 opt-in 或 feature-detect + fallback

## 0. 结论摘要

| 项 | 结果 |
| --- | --- |
| ④ hash-worker “可复现 hang” | **根因=基准 harness 泄漏（非产品 bug）**：recv 场景每次 64MiB 迭代新建 hasher 从不 dispose；修复前 verify() 不释放 worker。前修复实测：173 个泄漏 Worker/MessagePort、RSS 3709 MiB、0% CPU 停摆。修复后同场景 2/2 完成，created=terminated，RSS 444/430 MiB |
| ④ 产品加固 | verify() 终态并在 finally 终止 worker（幂等）；fail() 会 reject 处于背压的 credit/digest waiter（worker 死亡不再挂死接收循环）；新增 3 个 fail-before/pass-after 回归测试 |
| ④ Chromium e2e | 100 MiB 双页 A/B：worker 路径 digest 全等、0 错误；主线程任务时间 pre-hash 237.1→25.7ms（−89%）、receive 474.2→181.7ms（−62%）；wall 吞吐相同（63.3 MB/s，IO 受限） |
| ④ 发布决策 | **worker offload 默认开启**（≥16MiB、feature-detect、in-process WASM 回退、4MiB 在途上限），`VITE_HASH_WORKER=0` 作为一版 kill switch |
| ②③ 多路由器 | macOS Node v26 `reusePort` 第二次绑定返回 **ENOTSUP** → 实现 distributor 降级：supervisor 用 pauseOnConnect 把 raw socket 经 IPC 交给 N 个无状态 router，distributor 数据路径 CPU 0.04–0.06 µs/msg、1024/1024 连接零丢弃 |
| ②③ 扩展曲线 | 8 workers × {1,2,4} routers：307,256 / 341,329 / 217,668 msg/s（0 错误）；4 router 点为宿主 CPU 饿死（loadavg 12–13）。**路由 tier 不再是天花板**（每 router 1.30→0.78→0.66 core），天花板是共享宿主的 12 核（服务端已耗 498–616% of one core） |
| ②③ 故障转移 | kill worker 中途：客户端 2.2ms 感知断开（1006）、supervisor 206.1ms 重启、死房间→room-not-found、新房间/未受影响 shard 正常、registry 清理 rooms=0/piped=0，全部断言 PASS |
| ②③ 60s soak | 175,871 relay cycles（2,931/s）、2,984 ICE、238 房间 churn；p50/p90/p99/p999 = 0.773/1.001/1.644/2.868 ms；RSS 213.7→221.7 MB（ratio 1.037 平台化）；0 错误 |
| ① DO 真推送 | Durable Object + WS Hibernation：本地 wrangler(workerd+本地 D1) 2 页 Site 1MiB 加密传输 via push PASS、WS 阻断回退 long-poll PASS、sites 测试 3/3 |
| ① 推送握手（本地 workerd） | push vs long-poll：P50 **54.80 vs 89.51ms（−38.8%）**、P99 152.60 vs 157.95ms；HTTP req/handshake 8→4（另 2 WS）；分解：join D1 写 21.53ms + WS upgrade 17.85ms + pure relay 12.85ms（P50） |
| ① <10ms 判定 | **未达（本地）**：纯信令 relay 已进入单数字 ms，但 create/join HTTP+D1 写与 WS upgrade 占了 P50 的 72%。下一步需把 create/join 移入 DO 或预创建/复用房间（会改成员语义，未做） |
| 集成门禁 | tsc PASS、vitest **27/27** PASS、build PASS、build:sites PASS |

## 1. ④ 默认开启的完整证据链

1. 复现：`bench/offload/r3-repro.ts` + 观察器 → 前修复 173 live Worker/MessagePort、RSS 3.7GB、无 RESULT。
2. 修复：harness try/finally dispose + stall watchdog + 生命周期计数；产品 `src/client/crypto.ts` 加固（见上表）。
3. 证明：同场景 2/2 完成 32–33s，created=terminated，RSS 444/430 MiB；回归测试 fail-before/pass-after。
4. 浏览器：Playwright Chromium 159 headless，100MiB A/B 背靠背；worker 路径确认生效（receiver 1602 msgs、sender 102 msgs、0 错误）；digest/saved bytes 全等；主线程 CDP TaskDuration −62%~−89%。
5. 决策：默认开启；保留 `VITE_HASH_WORKER=0` kill switch；残余风险：headless loopback 非真实网络、峰值内存仅可归因 JS heap、worker 中途崩溃仍使该传输失败（可重试）、4MiB 在途上限在极快链路上的吞吐权衡未测。

## 2. ②③ 集群加固

- **宿主约束（硬证据）**：macOS Node v26 `net.listen({reusePort:true})` 第二次同端口绑定 ENOTSUP（errno -45）→ 本机无法验证 SO_REUSEPORT；实现两种 transport 自动探测，本机全部数据走 distributor 降级。
- **路由器复制**：`scripts/cluster.mjs --routers N`；确定性 shard 前缀路由（正确性不依赖 IPC 注册表）；router 进程自动重启；worker 表变更经 IPC 推送。
- **故障转移**：worker exit → 每个 router 销毁该 shard 的 piped socket（客户端立即 close，不 hang）、supervisor 清理死房间、100ms backoff 重启、广播 worker-up；新连接在 ~206ms 窗口内会被关闭而非排队（生产应排队/重定向）。
- **60s soak**：见 0 表。
- **结论**：复制 router 在本机不提升 ~330–390k 平台，因为宿主 CPU 是瓶颈（server 498–616% of one core）；要演示路由 tier 线性扩展需要 Linux 同构核 + worker 专用核 + 非共置压测。
- 残余风险：reusePort 路径 Linux-only 未验证；distributor 是单进程 accept 串行点（每连接，非每消息；高连接 churn 未压）；4 router 点为宿主饿死；failover 窗口关闭而非排队；房间无迁移（ephemeral）。

## 3. ① Durable Object 真推送

- 新文件 `src/server/room-do.ts`：每房间一个 DO；WebSocket Hibernation（`acceptWebSocket` + attachment + `webSocketMessage/Close/Error`）；配对即推 `paired`；offer/answer/ICE 立即转发；TTL alarm 清理；MAX_SIGNALS/角色规则复用 `readSignalRequest`。
- `src/server/worker.ts`：`/api/webrtc/rooms/<code>/ws?token=` —— 先用 D1 校验 token（同 hash/过期/closed 语义），再把 role/room 元数据经内部 header 转给 DO；HTTP leave 通过 `ctx.waitUntil` 通知 DO 关闭。
- `wrangler.sites.jsonc`：`ROOMS` binding + `v1 new_sqlite_classes` migration；`src/server/cf-do.d.ts` 最小 ambient 类型（无新依赖）。
- 客户端 `src/client/signaling.ts`：`openSitesSignaling` 协商期优先 WS push；配对前 upgrade 失败/超时（1.5s）回退到第二轮长轮询（复用已持有的 membership，不重复 create/join）；配对后 socket 失败直接报错（不静默重放）。
- 本地验证（wrangler 4.166.0 dev --local）：sites Playwright 3/3（HTTP API 不变；2 页 1MiB 加密传输经 2 个 /ws socket、0 个 HTTP relay POST、SHA256 正确；断开 WS 后回退 long-poll 完成 64KiB 传输）。
- 数字：见 0 表；push breakdown 表明 <10ms 的阻塞点是 create/join D1 写（21.5ms P50）与 WS upgrade（17.9ms P50），而不是信令 relay（12.85ms P50，轻载 smoke 总握手 P50 20.5ms）。

## 4. 目标矩阵（第三轮更新）

| 目标 | 状态 | 证据 |
| --- | --- | --- |
| 端到端 P99 <10ms | **未达**；瓶颈已分解 | 本地 workerd push P99 152.6ms；pure relay P50 12.85ms；join D1 21.5ms + upgrade 17.9ms 占主导。下一步：create/join 移入 DO/预创建房间 |
| 吞吐 ×10 | 未端到端演示（同机 2.06–2.12×）；容量模型 9.8× | 多 router 不提升平台；瓶颈=宿主 CPU；需专用核 + 非共置压测 + Linux reusePort/nginx/L4 |
| CPU −50% | 默认 hash-wasm −38%/MiB；worker 主线程 −62%~−89% | 见二/三轮报告；总 CPU 未减半 |
| 内存 −50% | 物理不可达 | 第二轮 ps 地板 57.5MiB > WS 目标 45.1MiB |
| 错误率 0 | 本轮全部场景 0 错误 | 矩阵/soak/failover/sites Playwright 全部 0 |

## 5. 集成门禁与残余风险总表

- 门禁：`tsc --noEmit` PASS；`vitest run tests/unit` 27/27 PASS；`npm run build` PASS；`npm run build:sites` PASS。
- 残余风险：见各节；另有 DO 休眠后内存 signals 计数重置（storage 恢复，relay 正确性不受影响）、重复同角色 socket 会广播（客户端不重连）、无 DO 吞吐/quota soak、无生产 D1/Workers 实测；reusePort Linux 路径未验证；distributor 单 accept 点；failover 206ms 窗口；worker 中途崩溃可重试但不可恢复。

## 6. 复现

```bash
# ④
npx vitest run tests/unit/hash-worker-lifecycle.test.ts
WATCHDOG_MS=90000 node bench/offload/.build/r3-repro.mjs
PLAYWRIGHT_PORT=43217 npx playwright test --config bench/offload/playwright.config.ts
# ②③
sh bench/scale/build.sh && sh bench/scale/run-r3-matrix.sh && node bench/scale/harden-r3.mjs
# ①
npm run build:sites && npx --yes --package=wrangler@4.166.0 -- wrangler d1 migrations apply DB --local --config wrangler.sites.jsonc
npx --yes --package=wrangler@4.166.0 -- wrangler dev --local --config wrangler.sites.jsonc --port 43179
node bench/push/harness.mjs --mode push --label push-rep1 && node bench/push/harness.mjs --mode longpoll --label longpoll-rep1
npx playwright test --config playwright.sites.config.ts
```

## 7. 独立验证（verifier2，分支 perf/r3/verify，独立 harness，merged e5f6efc 只读）

- 合并树门禁（独立重跑）：typecheck PASS；vitest 6 文件 / 27 测试 PASS；vite build PASS；build:sites PASS。
- R3-A worker 生命周期（独立 harness，前后对照）：merged 7/7 PASS；pre-fix base 2 项 FAIL（verify 无 dispose 8 轮泄漏 6 个 worker；worker 在背压中死亡 → update 悬挂超时，复现 hang 根因）。merged 通过：双路径 digest 等价、verify 自释放（created=8/terminated=8/leaked=0）、失败 rejection、abort 及时结算、spawn 失败主线程回退、8×9MiB 重复 8/8。根因描述准确、修复有效。
- R3-B cluster（独立重跑 + Lead 分类）：boot distributor 4w/2r PASS；跨 router 配对 6/6；6 房间×5 消息零跨房泄漏/零杂帧；双 router 均服务；worker failover 客户端 1.9ms 断开、652ms 恢复、dead room→404、同 shard 新房 OK、他 shard 正常；router failover 205ms 重启、服务持续。
- soak 假失败已归因（Lead 关注）：全新实例 baseline 50/50 连接；SIGKILL router 后 200/200 连接成功（0 错误 p50 0.27ms）；SIGKILL worker 后 200/200 成功（p50 0.26ms）→ 公共监听器从未关闭。早前 5,604 条 EADDRNOTAVAIL(local 0.0.0.0:0) 是压测端 ephemeral 端口/TIME_WAIT 耗尽（无 pacing churn ~2.6k sockets/s），非产品 bug；20ms pacing 后同序列 0 errors。
- 60s soak 独立复跑（verifier2 在 merged 工作树重建被 gitignore 的 bundle 后跑作者 harness）：166,444 cycles、p50/p99 0.866/2.626ms、0 errors、0 worker restarts、churn 238/238、RSS 208.4→217.5MB（ratio 1.044 平台）、结束 rooms/piped 0。
- DO push（独立本地 wrangler/workerd 重跑）：push 405 握手/4s 0 errors、4 HTTP req + 2 WS/握手；longpoll 399 握手 0 errors、8 req；P50 62.10→35.30ms（−43.2%）、P90 75.88→42.79（−43.6%）、P99 86.68→53.74（−38.0%）；push 分解 P50：join 12.65 / WS upgrade 12.55 / relay 6.74ms。语义审计：帧形状/SignalResponse 一致；/ws 鉴权 401/404；非文本/超限→invalid-message；offer sender-only、answer receiver-only、MAX_SIGNALS 256；leave→waitUntil notify→peer-disconnected；预配对失败回退 long-poll 复用 member；配对后 socket 错误直接 failed()。
- src diff 审计（5649e78..e5f6efc）：crypto 仅生命周期修复；session 默认开启 + 16MiB 门限 + kill switch；link.ts sites 分支；signaling.ts +184（push 客户端 + 长轮询抽取，无删除校验/超时/游标语义）；room-do.ts 新（规则与 HTTP relay 一致、D1 token 鉴权在 Worker）；worker.ts 仅 /ws 路由 + leave notify；http-signaling.ts 与 WS/dev signaling.ts 未改。未发现 bench 门控产品语义 / 删除校验 / 线上协议变更。
- 独立结论：round-3 候选 ACCEPT。残余风险：DO MAX_SIGNALS 计数在休眠驱逐后重置（relay 正确性不受影响）、同角色重复 socket 广播可能重复事件、push 数字为本地 workerd 非生产、Chromium e2e 为作者实跑未被独立重跑、reusePort Linux 路径不可在本机验证（distributor 已验证；共享数据路径经审计）、>60s soak/heap snapshot 未做。
