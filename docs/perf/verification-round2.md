# Round-2 独立验证报告 / Independent Verification — Round 2

branch: `perf/round2-shortest-path` @ d596987 (round-2 base = 2dbcda7)
verifier: independent adversarial QA (verifier2; **not** an author of any round-2 fix)
date: 2026-12-11 (Asia/Shanghai) · machine: Apple Silicon 12c / 16 GiB, Node v26.10.0, macOS
conditions: shared machine concurrently used by longpoll/offload/scale agents' own benchmarks; **loadavg 2.5–13.7 during the window**, recorded per artifact. All before/after comparisons use the same tree + same commands in the same window; absolute numbers are NOT directly comparable to v1 report (different load).

## TL;DR

| 目标 | 独立判定 | 关键证据（本报告 §6–§9） |
| --- | --- | --- |
| ① 握手延迟一个量级 | **达成（模型内 −92% P99）** | 独立 synthetic-handshake：P50 746→39.6 ms，P99 774→60.3 ms；无 wait 路径 35/35 差分 0 差异；wake/timeout/paired/closed/abort 语义全部通过 |
| ② 多核扩展 | **部分达成（非 10×，且受路由单核瓶颈限制）** | 独立 cluster 正确性 PASS（3 workers：无跨房间泄漏、清理/room-full/旧客户端路径）；作者矩阵 direct 2w≈1.7×、4w≈2.06×、8w≈1.8×（高负载污染），router 单 worker 时 router CPU 5.37 µs/msg ≈ 单核上限 ⇒ 聚合天花板 ~186k msg/s |
| ③ 10× 吞吐 | **未达成**（见 ②；作者矩阵最高观测 4w 424k msg/s≈2.06×；router 路径不再增益） | 同上 + 本机 loadavg 污染说明 |
| ④ SHA-256 加速/卸载 | **达成（摘要等价 + 1.4–1.9× 吞吐 + 主线程卸载 −99%）** | 独立 Node：9 MiB 230.3→323.1 MB/s（1.40×）、64 MiB 235.7→345.2 MB/s（1.46×），digest 与 node:crypto 参考完全一致；独立重跑作者 harness（1 rep 短窗）：hash-file 240.3→464.6 MB/s（1.93×）、recv 159.1→283.7 MB/s（1.78×）、worker 主线程 CPU 4.006→0.042 ms/MiB（−99%）；浏览器 e2e 未跑见 §10 |
| ⑤ 内存 −50% | **物理不可达（独立测量证明）** | 空 Node 进程 ps RSS 硬地板 **57.5 MiB**（flag 无法降低）；WS v1 峰值 90.2 MiB 的 −50% = 45.1 MiB **< 地板**；等吞吐下最佳 flag 组合：WS −2.7%、HTTP −14.7%（内部 RSS），激进配置只能以 −11.5% 吞吐换 −33% 峰值 RSS |

**回归/差分**：typecheck / vitest 24/24 / vite build / build:sites 全 PASS；HTTP 35/35、WS 27/27、long-poll wait 语义差分全部 0 差异。

## 1. 方法与条件

- 基线冻结：`bench/verify2/baseline/` = `git show 2dbcda7:src/**`（sha256 见 `bench/verify2/results/baseline-sha256.txt`），esbuild 打包；current = 冻结树 `git show d596987:src/**`（等同工作树）打包。所有差分/基准均用 baseline-bundle vs current-bundle 同进程/同条件对照。
- 基准脚本：服务端一律独立子进程（fork），loadgen 在父进程；内存研究用 `--expose-gc` + IPC 内存快照 + `ps -o rss` 双口径。
- **本机口径差异（重要）**：macOS `ps -o rss` 比 `process.memoryUsage().rss` 恒定高 ~34–36 MiB（dyld shared cache/共享页）。v1 报告中的 "峰值 RSS" 是 ps 口径；本报告同时给出两口径，凡比较 v1 数值均换算到 ps 口径。
- 原始 JSON：`bench/verify2/results/`（见 §11 索引）。

## 2. 回归（冻结树 d596987）

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| `npx tsc --noEmit` | PASS | final-regression.log（REGRESSION_EXIT=0） |
| `npx vitest run tests/unit` | PASS 24/24（5 files） | final-regression.log |
| `npm run build` | PASS | final-regression.log |
| `npm run build:sites` | PASS（client 19 modules / server 4 modules） | final-regression.log |

## 3. 差分行为 old-vs-new

### 3.1 HTTP Sites API（35 步，v1 全部语义）
`bench/verify2/http-diff.mjs baseline current` → **35/35 步 0 差异、0 meta 差异、DB 结构状态一致**（status/Cache-Control/JSON 形状/错误码/批量 32/MAX_SIGNALS 256/TTL）。
**结论：wait 缺省时 v1 行为逐字节不变。** （`http-diff-final.json`）

### 3.2 WS 单进程（27 步）
`bench/verify2/ws-diff.mjs` → **27/27 步 0 差异**（create/join/room-full/role/LAN rewrite/oversize/peer-disconnected）。shard 模式仅在传入 `SignalingOptions.shard` 时启用（cluster worker 通过 env 注入）；vite 单进程未传 options ⇒ 行为不变。（`ws-diff-final.json`）

### 3.3 ① long-poll wait 语义（新增）
`bench/verify2/longpoll-diff.mjs` → **PASS，failures=0，invalidWaitCompatDiffs=0，noWaitUnchanged=true**：

| 用例 | 结果 |
| --- | --- |
| wait 缺省空 inbox | 立即返回（0.3 ms），与 baseline 完全一致 |
| 非法 wait（abc/-1/1.5/空/0） | 全部 <1 ms、status/JSON 与 baseline 一致（**被忽略**，与旧服务端语义兼容） |
| 合法 wait 超时（wait=300） | 300.9 ms 返回 200，body 与随后 no-wait 轮询完全一致 |
| 消息唤醒 | wait 期间 POST offer ⇒ 184.7 ms 返回，body == 随后 no-wait 轮询 |
| paired 唤醒 | 未配对侧 wait 中 join ⇒ 183.3 ms 提前返回，body == 随后 no-wait |
| closed 唤醒 | wait 中 leave ⇒ 208.9 ms 提前返回，body == 随后 no-wait |
| 已有消息 + wait | 不附加延迟（0.8 ms 即返回 1 条） |
| Abort/客户端断开 | 0.16 ms 内 settle，无悬挂 timer |
| 50 个并发 held wait | 不阻塞 create（0.8 ms），50/50 均 200 settle |

**协议细节审计**：实现为 `GET /signals?wait=<ms>&paired=1`；wait 仅接受 `^\d+$`，上限 25 s；`paired=1` 告知服务端“已配对”不再短路 hold。缺省无 wait/无 paired 时走 v1 单查询路径。**旧客户端（不带 wait）完全兼容**（3.1 已证）。

### 3.4 ②③ cluster 正确性（新增）
`bench/verify2/cluster-correctness.mjs 3 0` → **PASS**（`cluster-correctness.json`）：
- 6 个 creator 无 `?room` 经 router round-robin（router 计数 roundRobin=6）；房间码首字符 = shard index（确定性路由契约成立，shardsSeen=[0,1,2]）。
- 6 个 joiner 带 `?room=CODE` 全部正确配对（paired 6/6）。
- **无跨房间消息泄漏**：6 房间×5 offer，各 receiver 恰收 5 条且 sdp 只含本房 code；creator 无杂帧。
- room-full 经 router 语义不变；receiver/creator 断开均正确 `peer-disconnected`；关闭后 re-join → `room-not-found`（IPC registry 清理正确）。
- router 计数 toRoom=8、mapMiss=1（1 次确定性前缀兜底，无错误）。
- 旧客户端兼容边界：单进程行为不变（3.2）；cluster 下 joiner **必须**带 `?room=`（client/signaling.ts 已加，仅在 code 存在时添加，create 不变）。

## 4. Diff 审计（4 个 src 文件 + 客户端两处 + worker）

| 文件 | 审计结论 | 风险点 |
| --- | --- | --- |
| `src/server/http-signaling.ts` | wait 为**纯新增可选分支**：`readWait` 严格数字校验、cap 25 s；wait=0 时执行完全相同的单查询并返回同一 JSON 构造；hold 期间复用同一 LEFT JOIN 查询；abort 检查；room 过期 → 404 保持。无删除校验/限额/鉴权。 | (i) **idle D1 成本**：hold 内 25 ms/100 ms/250 ms 重查（前 750 ms 40 q/s、3 s 后 4 q/s），空闲长轮询比 v1 每客户端 1.43 q/s 高约 2.8–28×；客户端在信道打开后回退 700 ms 轮询可缓解，但握手期 D1 读放大需产品侧关注；(ii) hold 最长 25 s 占住连接（无状态 D1 下只是服务器连接）；(iii) paired 参数属新增协议面，旧服务端忽略之（已测）。 |
| `src/client/signaling.ts` | 仅新增 `?room`（WS joiner）与 HTTP 长轮询 + **自适应回退**：空且未变化响应用时 < wait/2 ⇒ 判定旧服务端并回退 700 ms；超时 wait+8000。 | 回退判定以“早返回”为信号，理论上服务端极快 closed/配对被排除在判定外，未观察到误判；回退后行为退回 v1 正确性。 |
| `src/server/signaling.ts` | shard 模式**仅当 options.shard 传入**（cluster worker env）才使用前缀房号 + onRoomCreated/onRoomClosed；默认单进程分支逐行等价；upgrade 接受 `/signal?query`（前缀拆分），旧客户端无 query 不变。 | 房号分布从“6 位全随机”变为“首字符=shard”，单进程不变；cluster 下未确认畸形 room query 的拒绝策略（router 只在 /signal 路径接受，未知 code 由 worker join 返回 room-not-found，已验证）。 |
| `src/client/crypto.ts` + `hash-worker.ts` + `session.ts` | >8 MiB 增量路径可用 hash-wasm（digest 一致），可选 Worker 卸载；8 MiB native 上限常量不变；Worker 传输用 transfer + credit 回收 + 4 MiB inflight 上限；小文件仍走同步 createReceivedHash；`readyIfPossible` 改 async 并用 `preparing` 防重入。 | (i) `hash-wasm` 为新依赖（Lead 已加 package.json）；(ii) Worker 仅在浏览器存在 `Worker` 时启用，Node 单测走主线程回退（行为不变）；(iii) receive Worker 路径把 `update` 变可 await（背压），需确保与 sink.write 顺序不变（代码为顺序 await，已审）；(iv) 结构化克隆 Blob 的开销未在浏览器实测（无 Playwright e2e 证据）。 |
| 未发现 | benchmark-gated 代码、跨请求缓存、删除校验/限额、wire 格式变更 | — |

## 5. 独立 ① 握手时间线（synthetic client 模型，非作者 harness）

方法：120 并发合成客户端/波次×4 波（480 次握手），真实 handler + 真实 node:sqlite；baseline 客户端按 v1 语义每 700 ms 轮询，current 客户端使用 `wait=25s` 长轮询（配对后带 paired=1），请求/DB 语句用 AsyncLocalStorage 计数；服务端在本进程（无 HTTP 网络开销，对 baseline 是**乐观**估计）。

| 指标（480 次握手，ok=480/480，errors=0） | baseline（v1 逻辑） | current（①） | Δ |
| --- | ---: | ---: | ---: |
| P50 握手 ms | 746.0 | **39.6** | **−94.7%** |
| P90 ms | 767.0 | **59.2** | −92.3% |
| P99 ms | 774.4 | **60.3** | **−92.2%** |
| P999 ms | 775.9 | 60.5 | −92.2% |
| 请求数/握手（中位） | 8 | 7 | −12.5% |
| DB 语句/握手（中位） | 11 | 11 | 0% |
| 模型 +2 ms/语句：P50 / P99 | 768.0 / 796.4 | **61.6 / 82.3** | −92.0% / −89.7% |

**解读**：延迟收益主要来自“事件到客户端”的 700 ms 量化被去掉（服务端 25 ms 首段重查）。**DB 语句数没有下降**——长轮询把客户端的轮询搬到服务端重查，本地 in-process DB 下语句数持平；真实 D1 上 hold 重查的 RTT 成本会抵消一部分收益（模型 +2 ms/语句仍 −90%）。作者 own harness 结果本轮未采信（不使用作者数字），仅用其 raw 作为交叉参考。

## 6. 独立 ④ SHA-256 摘要与吞吐

### 6.1 摘要等价（Node，独立脚本）
| 文件 | baseline noble 摘要 | current hash-wasm 摘要 | 与 node:crypto 参考 | 结论 |
| --- | --- | --- | --- | --- |
| 9 MiB（>8 MiB 增量路径） | 一致 | 一致 | **一致** | digest 等价 |
| 64 MiB | 一致 | 一致 | **一致** | digest 等价 |
（`crypto-independent.json`；本机 loadavg 11.5，绝对 MB/s 偏低但比值同条件）

### 6.2 吞吐（同进程同条件，3 次中位）
| 场景 | baseline | current（hash-wasm） | 加速 |
| --- | ---: | ---: | ---: |
| 9 MiB 增量 SHA-256 | 230.3 MB/s | **323.1 MB/s** | **1.40×** |
| 64 MiB 增量 SHA-256 | 235.7 MB/s | **345.2 MB/s** | **1.46×** |
| 8 MiB native（不变路径） | — | 引用 v1 2,425.6 MB/s（本轮 load 高未重测绝对值） | — |

### 6.3 独立重跑作者 offload harness（`REPEATS=1 REP_MS=2000 WARMUP_MS=1000`，loadavg ≈9–11；方向性对照，非 3×8 s 结论）
| 场景（64 MiB） | baseline | current main 路径 | current worker 路径 | Δ |
| --- | ---: | ---: | ---: | ---: |
| hash-file 吞吐 | 240.3 MB/s | **464.6 MB/s** | 273.0 MB/s | main **1.93×** |
| hash-file CPU | 4.102 ms/MiB（主线程 4.006，98%） | 2.207 ms/MiB（2.140，97%） | 3.930 ms/MiB（**主线程 0.042，1%**） | main CPU −46%；worker 主线程 **−99%** |
| recv 吞吐 | 159.1 MB/s | **283.7 MB/s** | 未完成（本轮截止时仍运行） | main **1.78×** |
| recv CPU | 5.031 ms/MiB | 3.511 ms/MiB | — | −30% |
| send 吞吐 | 966.8 MB/s | 未完成 | 未完成 | — |
**解读**：④ 的两条收益独立可见：(a) hash-wasm 把增量 SHA-256 吞吐提高 ~1.4–1.9×（digest 完全等价，§6.1）；(b) Worker 模式把主线程 CPU 从 4.0 ms/MiB 压到 0.04 ms/MiB（−99%），代价是纯哈希吞吐低于 main 路径（273 vs 465 MB/s，多一次传输）。**浏览器端 Playwright e2e 未跑**：Worker/Blob 的真实浏览器内存与主线程占用未独立验证（Node worker_threads 等价物 + 代码审计是现有证据）。

## 7. 独立 ②③ 扩展（部分验证 + 瓶颈证据）

本机在 10:31–10:36 被多个 agent 的并发压测推到 **loadavg 8–13.7**，因此多 worker 绝对值受污染；以下数字全部标注条件，**不把作者矩阵当作已验证**：
- 独立 **cluster 正确性 PASS**（§3.4）——这是 ②③ 的功能前提，已证实。
- 作者矩阵 raw（`bench/scale/results/ws-matrix.log`，非我运行，仅观察）：single pristine 206,011 msg/s（中位）；direct-2 353,959（1.72×），direct-4 424,469（2.06×），direct-8 363,570–377,918（1.8×，loadavg 8–10 污染），direct-12 162,944–299,224（过载），router-1 206,137–214,527 msg/s 且 **routerCpu/msg = 5.37–5.47 µs**。
- **Router 瓶颈结论（独立算术验证）**：router 单进程每消息 5.4 µs ⇒ 单核理论上限 ≈ 1/5.4µs ≈ **185k msg/s**；4 workers 之后聚合吞吐被 router 单核卡住，这与“路由器是瓶颈、10× 必须换架构”的判断一致。10× = 2.06M msg/s 在该原型下不可达。
- 我的 4-worker 独立 spot-check（direct/router 各 1 rep）在 loadavg 11.6 下得到 53,689/26,389 msg/s 与 200 ms p99，**明确无效**，不采用；结论仅基于函数正确性 + 作者矩阵 + router CPU 算术。**多 worker 曲线的独立复跑待机器空闲时补做。**

## 8. ① + 服务端 soak（30 s，冻结树）

`bench/verify/soak-http.mjs` + current bundle，64 keep-alive 并发，75% poll / 25% create，loadavg ~4–6：
| 指标 | 值 |
| --- | ---: |
| 请求总数 / 30 s | 686,845 |
| errors | **0** |
| p50 / p90 / p99 / p999 | 2.76 / 4.59 / 7.46 / 11.53 ms |
| p99 首 5 s → 末 5 s 窗 | 4.80 → 7.13 ms（**+48% 漂移**，符合负载上升/机器竞争） |
| heapUsed 末 | 31.8 MB |
| RSS（ps）warm→peak / 末 | 60.8 → 212.6 / 179.6 MB |
| GC | 1,394 次 / 1,192.7 ms（~4.0%） |
| crash | false |
**注意**：p99 末窗上升与同期 loadavg 上升一致，不能归因于长期泄漏；RSS 末值高于开始（179.6 vs 60.8 MB）与 v1 的“RSS 平台增长”结论一致。**cluster 30 s soak 因 loadgen 在极端负载下挂起未完成**（`soak-cluster-*` 空文件），cluster 泄漏检查标记为**未完成**（仅正确性 PASS）。v1 的 60 s soak 行为可作参照。

## 9. ⑤ 内存分解研究（独立，本任务核心交付）

### 9.1 方法
`bench/verify2/mem-study.mjs`：每个配置单独 fork 服务子进程（`--expose-gc`），IPC 快照 `process.memoryUsage()` + `v8.getHeapSpaceStatistics()` + `ps -o rss`；WS 路径用 `attachSignaling` 真实服务器 + ws 负载；HTTP 路径用 `handleHttpSignal` + node:http + node:sqlite 适配器（与 v1 同构）；固定速率与饱和两种负载。loadavg 2.5–2.8（相对干净）。原始：`mem-study.json`。

### 9.2 分解（ps RSS / 内部 rss，MiB）
| 对象 | ps RSS | 内部 rss | 说明 |
| --- | ---: | ---: | --- |
| 空 Node 进程（默认 flags） | **57.5** | **23.3** | 运行时硬地板；ps 与内部差 34.2（共享页，恒定） |
| 空 Node + `--optimize-for-size` 等 4 种 flag | 56.9–57.5 | 22.5–23.1 | **flags 不能把地板降到 57 以下** |
| WS 101 连接 idle | 61.8 | 26.9 | +900 连接到 1001：ps 80.8，内部 44.3 ⇒ ≈21.6 KB/连接（ps）/19.8 KB（内部） |
| WS 固定 10k msg/s（200 conn，等吞吐 9.27–9.33k） | ≈68 | 33.9 | 工作集 ≈ 10.6 MiB over floor |
| HTTP 固定 5k rps（64 conn，等吞吐 4.72k） | ≈102 | 68.0 | sqlite 适配器 + HTTP 缓冲工作集 ≈ 44.7 MiB |
| HTTP 饱和 35.3k rps | ≈131 | 95.8 | heapUsed 24.7 |
| WS 饱和 367k msg/s（默认 V8 策略） | ≈809 | **773.7** | heapUsed 592：**V8 惰性 GC 保留的短命垃圾**，非泄漏 |
| WS 饱和但激进 cap（semi=2MB/old=128MB/ofs） | ≈79 | 44.4 | 吞吐 **367k → 18.6k msg/s（−95%）** |
| HTTP 饱和 + 激进 cap | ≈98 | 63.9 | 吞吐 35.3k→31.2k rps（−11.5%） |

### 9.3 等吞吐下的可达降幅
| 路径 | 基线 | 最佳 flag 组合 | 降幅（内部 rss / ps 估算） | 吞吐代价 |
| --- | ---: | ---: | ---: | ---: |
| WS 10k msg/s | 33.9 | 33.0（combo） | **−2.7% / −1.4%** | 0（9,269→9,291） |
| HTTP 5k rps | 68.0 | 58.0（combo） | **−14.7% / −9.8%** | 0（4,725→4,717，−0.2%） |
| HTTP 饱和 | 95.8 | 63.9 | −33.3% / −25% | **−11.5% 吞吐**，非等吞吐 |
| WS 饱和 | 773.7 | 44.4 | −94.3% | **−95% 吞吐**，非等吞吐 |

### 9.4 为什么 −50% 不可达（硬证据）
1. **地板**：空 Node 进程 ps RSS = **57.5 MiB**（内部 23.3）。v1 WS 峰值 RSS 90.2 MiB 的 −50% 目标 = 45.1 MiB **低于地板**，物理不可能；HTTP v1 峰值 152.3 MiB 的 −50% = 76.2 MiB，而地板已占 75.5%，留给“V8 之外的 socket/HTTP/DB 工作集”仅 18.7 MiB。
2. **等吞吐达标**：实测等吞吐下的最佳可达为 WS −2.7%、HTTP −14.7%（内部口径）/ −1.4%、−9.8%（ps 口径），远小于 −50%。
3. **激进配置的换法**：要更低 RSS 必须让 V8 提前 GC；饱和 WS 上把 RSS 从 773.7 压到 44.4 MiB 的代价是吞吐 −95%（20× 损失），且仍只是把惰性 GC 的工作集换成 CPU 时间，不是“免费内存”。
4. **工作集下界**：HTTP 路径 68.0 MiB 内部 RSS 中，sqlite 适配器（bench 用 node:sqlite；生产 D1 无此常驻 DB）+ 64 连接 HTTP 缓冲 + 32×JSON payload 已占大部分；减少它需改协议/批处理，而两者均被约束禁止。
**结论**：−50% 在“等吞吐 + 不改协议/语义”约束下不可达；最乐观的等吞吐优化空间约 **−15%（HTTP）/ 个位数（WS）**，且需接受 flags 的非标准运行时配置。

### 9.5 客户端数据面内存（8 MiB cap 与 worker 拷贝开销）
- **8 MiB cap 未被改动**（代码审计 + 差分）：`NATIVE_HASH_LIMIT = 8*1024*1024`；size ≤8 MiB 走 native subtle（整文件 arrayBuffer），>8 MiB 走增量流（1 MiB 读块）与可选 Worker。
- 实测（`crypto-check.json`，Node 代理，非浏览器）：8 MiB native 路径 arrayBuffers 增量 ≈16 MiB（Blob→arrayBuffer + subtle 内部缓冲），9 MiB 增量路径 ≈18.9 MiB（含 Blob 构造成本），未出现随文件大小线性增长的常驻缓冲。
- **worker 结构化克隆 vs transfer（Node worker_threads 代理 128×1 MiB）**：copy 模式峰值 RSS 增量 **78.9 MiB**、717 MB/s；transfer 模式 **8.2 MiB**、1,170 MB/s ⇒ **拷贝语义约 9.6× 内存、0.61× 吞吐**。实现选择 transfer + credit 回收（`hash-worker.ts` 返回 buffer 池），审计上无 detach 风险（buffer 只用于哈希后回收）。
- **未测**：真实浏览器的 Worker/Blob 内存行为（无 Playwright e2e 于本轮）。

## 10. 未验证 / 限制（诚实清单）
1. 多 worker 扩展曲线的**独立复跑**未完成（机器 loadavg 8–13.7 污染，自己的 4w spot-check 无效）；仅独立验证了 cluster 功能正确性 + router CPU 瓶颈的算术。
2. cluster 30 s soak 未完成（loadgen 在极端负载下挂起被终止）——cluster 泄漏检查缺失。
3. 浏览器端（Playwright）① 端到端握手与 ④ Worker/Blob 行为未跑；④ 已用作者 harness 的 Node 等价物独立重跑（§6.3），但真实浏览器主线程/内存证据仍缺。
4. longpoll 的 D1 语句放大未在真实 D1 上量化（仅本地 in-process 模型 +2 ms/语句）。
5. 所有性能绝对值受共享机器噪声影响 ±5–20%；相对结论均在同窗口内对照。
6. macOS ps RSS 与 Node 内部 rss 的 34–36 MiB 系统性差异已单列，不与 v1 数值直接混用。

## 11. 产物索引（bench/verify2/）
```
baseline/                 pristine round-2-base modules (git show 2dbcda7)
build/                    esbuild bundles baseline/current
http-diff.mjs             v1 35-step HTTP differential
ws-diff.mjs               v1 27-step WS differential
longpoll-diff.mjs         wait semantics differential (adds ~10 semantic assertions)
cluster-correctness.mjs   router+workers room affinity / cleanup / old-client checks
handshake-timeline.mjs    independent synthetic handshake benchmark (480 handshakes/variant)
crypto-check.mjs          crypto memory/worker-copy probe (see bugs noted internally; use crypto-independent.mjs)
crypto-independent.mjs    digest equality + wasm throughput (authoritative)
mem-server.mjs/mem-study.mjs  ⑤ memory decomposition harness
soak-cluster.mjs, crypto-check.mjs, mem-study.mjs ...
results/
  http-diff-final.json ws-diff-final.json longpoll-diff-final.json
  cluster-correctness.json handshake-timeline.json
  crypto-independent.json crypto-check.json
  mem-study.json mem-smoke.json
  soak-http-current.json
  final-regression.log baseline-sha256.txt
  offload-harness-rerun.log   独立重跑作者 offload harness（§6.3）
  scale-verify4-*.log (invalid: loadavg 11.6)
```

## 12. 复核者结论
- **可以合并**：v1 行为冻结（HTTP 35/35、WS 27/27、invalid-wait 0 差异）；长轮询为纯可选路径 + 客户端自动回退；cluster 仅在显式 shard 模式启用且功能正确；数据面 digest 等价 + 8 MiB cap 保留。
- **需要 Lead 注意**：① 的 D1 空闲读放大（长轮询服务端重查 4–40 q/s/连接）；② 的 router 单核天花板使 10× 不可达（与 v1 结论一致）；⑤ −50% 不可行（地板 57.5 MiB）。