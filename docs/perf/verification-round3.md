# Round-3 独立验证报告 / Independent Verification — Round 3

branch: `perf/r3/verify` (base 5649e78) · verifier: **verifier2** (independent; not an author of any r3 fix)
merged candidate verified: `perf/r3/integration` @ **e5f6efc** (read-only dir `/Users/kanade/proj/webrtc-r3-verify-merged`)
date: 2026-12-11 (Asia/Shanghai) · Node v26.10.0 · macOS Apple Silicon 12c/16GiB · shared machine, loadavg recorded per artifact.

## TL;DR — verdict matrix

| 验证项 | 判定 | 独立证据 |
| --- | --- | --- |
| 合并树回归 gates | **PASS** | `npm run typecheck && test:unit && build && build:sites` → vitest **27/27 (6 files)**, builds OK (`/tmp/r3-merged-regression.log`) |
| R3-A worker 生命周期 / 根因 / 修复 | **PASS（先复现、后验证修复）** | 独立 harness：pre-fix base 2 项 FAIL（6/6 worker 泄漏、backpressure 失败=timeout 悬挂）；merged **7/7 PASS**（digest 等价、verify 自释放、失败 rejection、abort/fallback） |
| worker default-on 安全性 | **PASS（含 residual）** | 代码审计 + digest/lifecycle 实测；size-gate 16 MiB、feature-detect、spawn 失败回退、`VITE_HASH_WORKER=0` kill switch；Chromium e2e 为作者实跑（本报告标注 reviewed-not-rerun） |
| R3-B cluster 路由/亲和/泄漏 | **PASS** | 独立：distributor 双 router 启动、跨 router 配对、6 房间×5 消息 **0 跨房间泄漏/0 杂帧**、两个 router 均有流量 |
| cluster failover | **PASS** | 独立：kill worker → 客户端 1.9ms 断开、652ms 恢复、dead room gone、新房间可建于同 shard、他 shard 不受影响；kill router → 205ms 重启、服务持续、worker 全活 |
| cluster 监听器存活分类（Lead 重点） | **PASS — 早前 soak 失败=压测端端口耗尽，非产品 bug** | 全新实例：baseline 50/50；**kill router 后 200/200 连接成功（0 错误，p50 0.27ms）；kill worker 后 200/200 成功（p50 0.26ms）** |
| cluster soak（独立） | **PASS** | 我的 paced 25s soak：5,544 handshakes，0 errors，rooms→0；**独立重跑作者 60s soak：166,444 cycles，p99 2.63ms，0 errors，0 restarts，RSS 1.044× 平台、清理干净** |
| DO push 语义差分（本地 workerd） | **PASS（本地独立重跑）** | 我本地起 wrangler dev+DO：push 405 握手/4s **0 errors**，请求 4/握手；longpoll 399 握手 0 errors、8 请求/握手 |
| DO push 握手数字 | **达成（独立本地）** | P50 62.1→**35.3ms（−43.2%）**，P99 86.68→**53.74ms（−38.0%）**，P90 −43.6%，HTTP 请求 −50%，另加 2 WS/握手（concurrency=8, warmup 1s, measure 4s, 1 rep, loadavg 2.2–4.6） |
| src diff 审计（语义漂移/bench 门控） | **未发现阻断问题** | 4 文件逐行审计；无删除校验/限额；无 bench-only 分支；push 路径的已知 residual 与作者 summary 一致 |

## 1. 方法
- 独立 harnesses（本人编写）均在 `bench/verify3/`，**只读** merged 目录（不写 merged 代码；worker bundle 构建到我的 scope）。baseline 对照使用我的 worktree HEAD=5649e78（round-2 集成）。
- 作者 harness/测试只用于 **交叉参考**；本报告区分 **re-run（我跑的）** 与 **reviewed（只读作者产物）**。

## 2. 回归（merged e5f6efc）
typecheck / vitest **27/27**（24 旧 + 3 新 hash-worker-lifecycle）/ vite build / build:sites 全部 PASS。`tests/sites/` 增加 push 与 fallback 两个 Playwright 用例（作者实跑 3/3；本轮未重跑）。

## 3. R3-A worker 生命周期（`bench/verify3/worker-lifecycle.mjs`）

| 独立测试 | pre-fix base (5649e78) | merged (e5f6efc) |
| --- | --- | --- |
| main 路径 digest（hashFile + received stream vs node:crypto） | PASS | **PASS** |
| worker 路径 digest（同上） | PASS | **PASS** |
| verify() 无 dispose 时释放 worker（8 轮） | **FAIL：created=6 terminated=0 leaked=6** | **PASS：created=8 terminated=8 leaked=0** |
| worker 在 backpressure 中死亡 → 等待的 update 必须 reject | **FAIL：timeout（悬挂，根因复现）** | **PASS：rejected** |
| 重复 worker lifecycle（8×9MiB，digest 每轮一致） | PASS | **PASS 8/8，p50 32.1ms/iter，结束后 live worker=0** |
| abort mid-flight 及时 settle + 无泄漏 | PASS | **PASS（rejected, created=1 terminated=1）** |
| spawn 抛错 → 主线程回退 digest 一致 | PASS | **PASS** |

**结论**：合并前“可复现 hang”的根因被独立复现为两类产品级缺口——(a) `verify()` 不释放 worker（调用方忘 dispose 即每传输泄漏一线程；作者归因的 bench 泄漏正是此形态），(b) worker 失败时 backpressure waiter 只 resolve 不 reject → 接收循环永久挂起。merged 修复（verify finally 关闭、fail() 结算 waiter、关闭后状态不可复用）经独立测试全部通过。**根因描述准确，修复有效。**

default-on 安全性（审计）：`session.ts` 使用 `VITE_HASH_WORKER !== '0'`（默认开，可一键关）、`WORKER_MIN_BYTES=16MiB` size gate、`typeof Worker === 'undefined'` feature-detect、spawn/初始化失败回退主线程、digest 不变。玩家无意变更数据面协议/8MiB 语义。

## 4. R3-B cluster（`bench/verify3/cluster-harden.mjs`, `failover-connects.mjs`）
merged + 4 workers / 2 routers / distributor (macOS fallback)：

| 测试 | 结果 |
| --- | --- |
| boot: transport=distributor, 双 router listening | PASS |
| 跨 router 配对（create/join 为不同连接） | PASS 6/6 |
| 无跨房间泄漏 + creator 无杂帧 | PASS（6×5 消息，逐房间 sdp 校验） |
| 两个 router replica 均服务 | PASS（conn 6/6, toRoom 0/6） |
| worker failover | PASS：clients close 1.9ms、恢复 652ms、dead room→room-not-found、同 shard 新房可建、他 shard 正常 |
| router failover | PASS：重启 205ms、服务持续、workers alive |
| 独立 paced soak 25s | PASS：5,544 handshakes，0 errors，0 restarts，final rooms 0，RSS 377MB(末) |
| fresh-instance soak 25s（无前置 failover） | **0 unexpected errors**（5,658 handshakes）；roomsPlateau 采样在尾部有 6 个在途房间（harness 采样时机），非泄漏 |
| 作者 harden-r3 重跑（merged, 新 build，我执行） | **PASS**：failover clientClose 1.9ms / restart 205.1ms / 0 errors / registry 清理；**60s soak 166,444 cycles（2,774/s）、p99 2.63ms、p999 13.3ms、0 errors、0 worker restarts、churn 238 created/closed、RSS 208.4→217.5MB (ratio 1.044, plateau)、末 rooms 0/piped 0** |

### 4.1 Lead 指定的早前 soak 失败分类（master evidence）
现象：failover 测试后同一实例 soak 出现 5,604 个 `connect EADDRNOTAVAIL 127.0.0.1:59049 - Local (0.0.0.0:0)` + `socket hang up`。
独立分类实验（全新实例）：baseline 50/50 连接成功 → SIGKILL router[0] → 1.2s 后 **200/200 顺序连接成功（0 错误，p50 0.27ms）**；SIGKILL worker(shard 1) → 重启（restarts=1）→ **200/200 连接成功（p50 0.26ms）**；listener 端口在整个过程中存活。
**判定**：public listener 在 failover 后 **未关闭**；早前错误是**压测端资源耗尽**（未限速 churn ≈2,600 socket/s，macOS 临时端口/TIME_WAIT 耗尽；`EADDRNOTAVAIL` 的 local 0.0.0.0:0 特征一致）。同一 harness 加入 20ms/cycle pacing 后，failover→soak 序列 **0 错误 PASS**。**不是产品 bug；但也非协议级正确性证据——已用独立 paced soak + 200/200 连接测试补足。**

## 5. R3-C DO push（本地 wrangler/workerd 独立重跑 + 静态审计）
本地环境：`npx wrangler@4.166.0 dev --local`（D1 local + 迁移 + DO），副本目录 /tmp/r3m2（merged 只读，未修改）。作者 harness A/B 同条件本地重跑（每模式 1 rep，warmup 1s，measure 4s，C=8）：

| 指标 | long-poll | DO WS push | Δ |
| --- | ---: | ---: | ---: |
| 握手 P50 | 62.10 ms | **35.30 ms** | **−43.2%** |
| 握手 P90 | 75.88 ms | 42.79 ms | −43.6% |
| 握手 P99 | 86.68 ms | **53.74 ms** | **−38.0%** |
| P999 | 91.23 ms | 64.55 ms | −29.2% |
| HTTP 请求/握手 | 8 | **4** | −50% |
| WS/握手 | 0 | 2 | — |
| errors | 0（399 握手） | 0（405 握手） | — |
| push 分解 P50 | — | join 12.65 / WS upgrade 12.55 / relay 6.74 ms | — |

作者 3×8s×N16 数字（reviewed）：P50 89.51→54.80ms、P99 157.95→152.60ms、纯 relay P50 12.85ms。方向与本地独立结果一致；绝对差来自并发/采样窗口/负载条件不同。

**语义差分（审计 + 结构验证）**：
- push 帧 = `SignalResponse` JSON：`{type:'paired'}`、relay `{type,sdp}`、`{type:'ice-candidate',candidate}`、`{type:'peer-disconnected'}`；与 v1 WS 信令相同形状（HTTP 长轮询用 `{seq,signal}` 包裹，客户端事件层同构消费）。
- 错误码：`/ws` 无/坏 token→401 unauthorized；无房间/过期/已关闭→404 room-not-found；非 text/>128KiB/未知类型→WS `{type:'error',code:'invalid-message'}`；offer 仅 sender、answer 仅 receiver；MAX_SIGNALS 256 计数保留（DO 本地计数，见 residual）。
- HTTP API 语义不变：`src/server/http-signaling.ts` 在 r3 diff 中**未修改**；create/join/signals/leave 及 35 步行为保持 r2 已验证状态。leave 成功后 `waitUntil(notifyRoomClosed)` 让在线 peer 收 push peer-disconnected。
- 回退：client `openSitesSignaling` 先 HTTP create/join（成员语义不变）→ WS 升级；error/未配对 close/1.5s 超时 → `startHttpPolling` 复用 member（不重建/不重复 join）；已配对后 socket 异常→failed()（避免重复投递）。旧部署（无 /ws）自动回退长轮询。
- 已知 residual（与作者 summary 一致，非阻断）：DO 的 MAX_SIGNALS 计数仅内存，hibernation 驱逐后可能重置（中继正确性不受影响）；同角色重复 socket 会广播给全部同角色 socket（重复连接可收重复事件）；生产 D1/Workers 延迟未测。

## 6. Diff 审计（5649e78..e5f6efc, src/）
| 文件 | 变更 | 结论 |
| --- | --- | --- |
| `src/client/crypto.ts` (+48) | credit/digest waiter 可 reject；fail() 结算全部 waiter；verify() finally 关闭 worker；关闭后 update/verify 抛错；dispose 幂等 | **语义保持**（digest/8MiB cap/worker 协议不变），修复 hang/泄漏根因 |
| `src/client/session.ts` (+11) | worker offload 默认开（`!== '0'`）、16MiB size gate、注释 | **无 wire 变化**；feature-detect + 回退齐全；kill switch 可用 |
| `src/client/link.ts` (+6) | sites 模式改用 `openSitesSignaling` | 兼容；失败回退内建 |
| `src/client/signaling.ts` (+184) | 新增 `openSitesSignaling`；抽出 `startHttpPolling`（逻辑=原长轮询） | 未删除校验/超时/游标语义；回退仅在配对前 |
| `src/server/room-do.ts` (+197 new) | DO 每房间：D1 token 鉴权在 Worker 侧完成后转发；hibernation WS；pair/relay/role 规则/MAX_SIGNALS/TTL alarm/leave 通知 | 与 HTTP relay 规则一致；residual 见 §5 |
| `src/server/worker.ts` (+33) | `/ws` 升级路由（仅 Upgrade 头）；leave 后 waitUntil 通知 DO | HTTP 路由/状态码不变 |
| `src/server/cf-do.d.ts` (+25 new) | 本地 ambient DO 类型 | 仅类型，无运行时 |
| 其他 | scripts/cluster.mjs、bench/** 为原型/压测代码；`tests/` 增加用例 | 产品 src 无 bench-gated 语义；`http-signaling.ts`/`signaling.ts` 未改 |

## 7. 残余风险 / 未验证
1. DO push 的本地 workerd 数字不代表生产 Workers/D1；生产需 staging 复测（作者已注明）。
2. DO MAX_SIGNALS 计数在 hibernation 驱逐后可能重置；同角色重复 socket 广播重复事件（建议生产按 role 去重）。
3. Chromium 100MiB worker e2e（作者实跑）本轮未重跑；本报告仅重跑 Node 等价的生命周期/digest。
4. 长时泄漏结论基于 25s（我的 harness）与 60s（作者 harness 我的重跑，RSS ratio 1.044、0 restarts）；更长（>=5min）+ heap snapshot 未做。
5. 本机 macOS 无 SO_REUSEPORT → 仅验证 distributor fallback；reuseport 路径（Linux）未在本机验证（代码审计：两条 transport 共用同一 router data path）。
6. 共享机器 loadavg 1.7–4.6 期间测量，绝对值有噪声；A/B 同窗口同条件。

## 8. 产物
`bench/verify3/`: `lib/util.mjs`, `worker-entry.ts`, `worker-lifecycle.mjs`, `cluster-harden.mjs`, `failover-connects.mjs`, `results/*.json|log`（merged/base 运行、分类实验、soak）。
frozen merged head: e5f6efc。作者产物（`bench/push/results`, `bench/scale/results`, `bench/offload/results`）作为 reviewed 交叉参考。
