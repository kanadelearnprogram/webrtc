# 第二轮性能工程报告（最短路径 ①–⑤ 落地与实测）

- 仓库：webrtc-encrypted-transfer；分支 `perf/round2-shortest-path`（基于第一轮 `perf/core-api-p99` @ 2dbcda7）
- 第一轮结论：[PERF_REPORT.md](PERF_REPORT.md)（P99 本地达标；10×/CPU−50%/内存−50% 不可达+硬证据）
- 本轮（用户“继续”指令）：把最短路径中**仓库内可实现**的部分落地并用实测证明；架构/扩展类原型明确标注“使用现有 12 核、无新增机器/云资源”。
- 环境：macOS Apple Silicon 12 核 / 16 GiB；Node v26.10.0；共享机器（loadavg 逐 rep 记录，前后同条件）
- 约束：协议/业务语义不变（默认关闭新能力时单进程行为逐字节不变）；每步 git commit

## 0. 结论摘要（TL;DR）

| 最短路径项 | 结果 | 关键数字 |
| --- | --- | --- |
| ① Sites HTTP 信令端到端握手延迟 | **已落地并达成一个数量级改善** | 3 reps×8s：握手 P99 **1302.7 → 55.8 ms（−95.7%，23.4×）**、P50 1137.0 → 41.4 ms（27.5×）；独立验证模型 P99 774.4 → 60.3 ms（−92.2%）。代价：等待窗 D1 读放大 16.73→92.33 语句/握手（5.5×）、峰值 RSS 54.6→88.3 MB（见 §1.4） |
| ②③ 吞吐 10×（本机多核分片） | **结构性可达、同机端到端未达 10×** | 最大实测 2.06×（4 workers，424,469 msg/s）；容量模型：5.33 µs/msg → 12 专用核 ≈ 2.25M msg/s ≈ **9.8× v1 230,915**；单 JS 路由器上限 ~242k msg/s（≈1.9×）是真瓶颈；分片正确性独立验证 PASS |
| ④ 数据面 SHA-256 加速 | **已落地（默认）：发送预哈希 +64.7%、接收 +68.4%、CPU/MiB −24%~−38%** | 默认进程内 hash-wasm：sender 301.9→497.2 MB/s、recv 251.0→422.6 MB/s；worker 卸载（实验性 opt-in）主线程 CPU −85%~−99% 但存在可复现 Node bench hang，默认关闭；digest 与 node:crypto 全部一致；8 MiB 上限不变 |
| ⑤ 内存 −50% | **物理不可达（硬证据）** | 空 Node ps RSS 地板 **57.5 MiB** > WS 目标 45.1 MiB；HTTP 目标 76.2 MiB 而地板占 75.5%；等吞吐最优：WS −2.7%、HTTP −14.7%；激进 flag 可 −33% 但吞吐 −11.5% |
| 错误率 0 | 可测范围内保持 | 本轮全部压测/差分/soak 0 错误（含 30s 686,845 请求 soak） |

结论：①和④是**真实、可合入**的改进；②③证明“10× 在架构上可达，但需要专用核 + 可扩展 L4 路由 + 非共置压测”，同机演示上限 2.06× 受宿主机总 CPU 约束；⑤维持第一轮“不可达”结论并补齐了可量化证明。

## 1. ① 端到端握手延迟：Sites HTTP 信令长轮询

### 1.1 实现（commit 50a69f6 + d596987）

- 服务端 `GET /signals` 新增可选 `wait=<ms>`（上限 25 s）：收件箱为空/未配对/未关闭时保持请求，按自适应节奏（前 750 ms 每 25 ms、3 s 内每 100 ms、之后每 250 ms）重跑同一条单语句收件箱查询；收到新消息/关闭/首次配对时立即返回。**无 `wait` 时保持 v1 单次查询行为逐字节不变**。
- 客户端：协商期间使用长轮询并立即续拉，带 `paired=1` 提示避免“已配对”导致的忙轮；探测到旧服务端（快速返回空、且耗时 < wait/2）自动回退 700 ms 轮询；DataChannel 打开后仍停止轮询。
- 兼容性：v1 35 步 HTTP 差分 0 差异、27 步 WS 差分 0 差异（独立验证）。

### 1.2 握手延迟（作者 harness：真实客户端 bundle + 服务端子进程 + node:sqlite D1 适配器，32 并发会话，2s warmup + 8s ×3 reps）

| 指标（3 reps × 8 s 中位数） | 基线（700 ms 轮询） | 长轮询 | Δ |
| --- | ---: | ---: | ---: |
| 握手 P50 | 1137.0 ms | **41.4 ms** | **−96.4%（27.5×）** |
| 握手 P90 | 1273.5 ms | **51.3 ms** | −96.0% |
| 握手 P99 | 1302.7 ms | **55.8 ms** | **−95.7%（23.4×）** |
| 完成握手数 / 错误 | 288 / 0 | 576 / 0 | — |
| 每握手 HTTP 请求 | 13.40 | **10.03** | **−25%** |
| 每握手 poll 数 | 8.8 | 6.0 | −32% |
| 每握手 DB 语句 | 16.73 | 92.33 | **+5.5×（等待窗读放大，见 §1.4）** |
| 每握手服务端 CPU | 3.58 ms | 3.96 ms | +11% |
| 服务端 CPU 占单核 | 4.3% | 9.5% | +5.2pp |
| 服务端峰值 RSS | 54.6 MB | 88.3 MB | +62%（64 个并发 held 请求） |
| 并发 held 长轮询峰值/均值 | — | 64 / 57.8 | — |
| **tuned100 变体**（100 ms 常数，3s 后 250 ms） | 1302.69 ms P99 | **208.81 ms P99**（P50 161.12） | −84.0%；DB 语句/握手 **39.02**（vs 默认 92.33）|
| **模型 D1（+2 ms/语句）** | P99 **1326.81 ms** | P99 **79.71 ms**（P50 56.57） | **−94.0%** |

### 1.3 独立验证（verifier2，自有合成客户端模型，480 次握手，进程内 handler+sqlite）

| 指标 | 基线 | 长轮询 | Δ |
| --- | ---: | ---: | ---: |
| P50 | 746.0 ms | **39.6 ms** | −94.7% |
| P90 | 767.0 ms | 59.2 ms | −92.3% |
| P99 | 774.4 ms | **60.3 ms** | −92.2% |
| 请求/握手 | 8 | 7 | −12.5% |
| DB 语句/握手 | 11 | 11 | 0% |
| 模型 D1（+2 ms/语句）P99 | 796.4 ms | **82.3 ms** | −89.7% |

语义差分全部 PASS：wait 缺省逐字节不变；非法 wait（abc/-1/1.5/空/0）忽略且 <1 ms 返回相同 JSON；wait=300 超时 300.9 ms 返回空体；wake-on-message 184.7 ms、paired 183.3 ms、closed 208.9 ms；abort 0.16 ms 释放；50 个并发 held 请求不阻塞 create（0.8 ms）且全部正常结束。

### 1.4 代价与残余风险（诚实声明）

- **D1 读放大与内存是真实代价**：服务端每 25/100/250 ms 检查一次收件箱。作者 3×3 轮实测每握手语句 **16.73→92.33（5.5×）**、峰值 RSS **54.6→88.3 MB（64 个并发 held 请求）**、服务端 CPU 占单核 4.3%→9.5%；verifier 模型（立即 join）测得 11→11。实际值取决于握手节奏与并发。按代码节流：单个 held 连接在前 750 ms 约 40 次查询/s，3 s 后 ~4 次/s（v1 客户端 1.43 次/s）。**需要产品侧按 D1 计费/限额与内存预算决策**；彻底解法是 Durable Object/WebSocket Hibernation 事件推送（真正 push、无读放大）。**部署配置建议**：默认 25 ms 快档适合延迟优先；若 D1 计费/配额敏感，采用 **tuned100 变体**（每次持有前 100 ms 恒定节奏、3 s 后 250 ms）——握手 P99 1302.7→208.8 ms（仍 6.2×），DB 读放大从 5.5× 降到 **2.3×**（39.02 vs 16.73 语句/握手），是延迟与 D1 成本的折中点。
- 仅在握手窗口使用；DataChannel 打开即停止轮询。
- 旧服务端兼容回退路径已实现并验证：新客户端对旧服务端 96 次握手 P50 1161.7 ms / P99 1302.1 ms（正确回退到 700 ms 轮询）；**旧客户端对新服务端** 96 次握手 P50 1173.0 ms / P99 1306.9 ms（无 `wait` 路径行为不变）。

## 2. ②③ 吞吐 10×：本机多核分片扩展原型

### 2.1 实现（commit 50a69f6 + d596987）

- `attachSignaling(server, options)`：可选 `shard {index,count}`——房间码首字符绑定 shard（仍为 6 位 A-Z/0-9），使薄路由可按码前缀把 joiner 路由到房主进程；`onRoomCreated/onRoomClosed` 钩子给路由维护 room→shard 注册表；`/signal?room=CODE` 查询串被接受，纯 `/signal` 单进程行为不变。
- `scripts/cluster.mjs`：Node net 薄路由（只解析请求行，不做 WS 帧解析），按 `?room=CODE` 路由、无 query 轮询分配、IPC 注册表 + 前缀兜底、原始 TCP 双向 pipe 带背压。
- 客户端一行（已由 Lead 提交 d596987）：join 时 WS URL 追加 `?room=CODE`。

### 2.2 实测扩展曲线（同一 12 核宿主；worker 与 loadgen 为独立进程；2s warmup + 8s ×3 reps 中位数；loadavg 逐 rep 记录，高负载点为受污染下界）

| 场景 | 聚合 msg/s | 相对单进程(206k) | worker CPU µs/msg | router CPU µs/msg | p99 ms | 错误 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| single-pristine | 206,011 | 1.00× | 5.18 | — | 7.2 | 0 |
| single-current（分片代码、单进程模式） | 214,824 | 1.04× | 5.33 | — | 6.9 | 0 |
| direct-2 | 353,959 | 1.72× | 6.99 | — | 8.4 | 0 |
| **direct-4** | **424,469** | **2.06×** | 11.52 | — | 12.7 | 0 |
| direct-8 | 367,518 | 1.78×（宿主过载下界） | 14.29 | — | 153.6 | 0 |
| direct-12 | 288,168 | 1.40×（过载下界） | 16.64 | — | 200 | 0 |
| router-1 | 214,527 | 1.04× | 5.80 | 5.37 | 6.2 | 0 |
| router-2 | 336,227 | 1.63× | 7.34 | 3.69 | 9.2 | 0 |
| router-4 | 388,770 | 1.89× | 11.30 | 3.42 | 12.5 | 0 |
| router-8 | 335,922 | 1.63× | 11.37 | 3.93 | 29.4 | 0 |
| router-12 | 311,312 | 1.51× | 12.24 | 4.25 | 46.3 | 0 |

### 2.3 HTTP 信令多进程扩展曲线（同一 12 核，node:sqlite，每进程 C=32 独立压测）

| 进程数 | 聚合 rps | 相对单进程 | P99 | CPU ms/req | 峰值 RSS 总 | 错误 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 27,865 | 1.00× | 2.3 ms | 37.7 µs | 107 MB | 0 |
| 4 | 69,355 | 2.49× | 4.4 ms | ~60 µs | ~400 MB | 0 |
| 8 | 80,915 | 2.90× | 12.2 ms | ~75 µs | ~690 MB | 0 |
| 12 | 81,865 | 2.94× | 25.6 ms | 83.8 µs | ~895 MB | 0 |

曲线在 ~86k rps 饱和：12 个 server 进程 + 12 个共置 loadgen 进程把 12 核全部占满（CPU/req 0.038→0.088 ms 是竞争代价）。容量模型：单 server ~0.038 ms/req ≈ 26.5k rps/核 → **12 专用核 ≈ 318k rps ≈ 11.3×**；与 WS 结论一致：10× 需要专用服务核 + 非共置压测/外部客户端（Sites/Workers 平台本身按实例水平扩展）。

### 2.4 10× 可行性判定（硬证据）

- **容量模型**：单进程服务成本 5.33 µs/msg（低竞争）→ 1 核 ≈ 187,646 msg/s → **12 专用核 ≈ 2.25M msg/s ≈ 9.8× v1 230,915**。若 ≥13 个专用 worker 核，10× 在服务端 CPU 上是可达的。
- **同机端到端上限 2.06×**：worker 与 loadgen 共享同一 12 核（loadgen 自身 ~9.2 µs/msg，高并发时总计 >12 核），宿主高负载（loadavg 9–13）进一步压低结果；这是测量环境约束，不是协议/分片语义问题。**清洁负载补充验证**（post-matrix，loadavg 2.6–3.3，24 pairs/loadgen，1 rep×3s）：direct-2 **436,554 msg/s = 2.12×**（每 worker 218k ≈ 单进程 206–215k，近线性）；GC 修正采集后 2-worker 约 1,770 事件/122.6 ms 停顿（~3% CPU，不是瓶颈）。
- **真瓶颈是路由器**：单 JS TCP 路由 3.4–5.4 µs/msg → 单进程上限 ~186–242k msg/s，router-8/12 聚合停在 311–336k；要超过 ~2× 必须把路由层做成可水平扩展的 L4（SO_REUSEPORT / nginx stream / HAProxy / 云平台边缘）或每分片直连端点 + 服务发现。
- 房间亲和正确性独立验证 PASS：6 creators round-robin、码前缀→shard 契约成立、6 joiners 经 `?room=` 全部配对、**6 房间×5 消息零跨房泄漏**、room-full/room-not-found/peer-disconnected/注册表清理均正确。
- 残余风险：cluster 30 s soak 因 loadavg>13 未完成（缺失泄漏检查）；生产需一致的 room placement/registry（如 Redis/DO 带 TTL）与旧客户端迁移策略。

## 3. ④ 数据面 SHA-256 加速（hash-wasm + Web Worker 卸载）

### 3.1 实现（commit 50a69f6）

- `hash-wasm` WASM 增量 SHA-256（懒加载动态 import，运行时失败回退 @noble/hashes；digest 不变）。
- 新增 `src/client/hash-worker.ts` + crypto/session 接线：>16 MiB 的发送端预哈希与接收端流式哈希**可选**卸载到 Worker（`VITE_HASH_WORKER=1`；4 MiB 在途上限 + credit 归还 + buffer 池复用 + 背压，不 detach 仍需给 sink 写的数据）；无 Worker/未启用时走进程内 hash-wasm，再失败回退 noble；**8 MiB 原生 subtle 上限与 wire 格式不变**。**默认关闭 Worker**：见 §3.3 可复现 hang。
- 主线程按需加载：懒加载 WASM chunk 18.01 kB（gzip 6.87 kB）、worker chunk 24.30 kB，初始 bundle 仅 +4.7 kB。

### 3.2 基准（64 MiB，独立子进程，2s warmup + 8s ×3 reps 中位数；CPU 含主线程+worker 总 CPU，main 为主线程）

| 场景（clean re-run，64 MiB，warmup 2s + 3×8s 中位数） | 基线 | 新版（**默认 = 进程内 WASM**） | Δ |
| --- | ---: | ---: | ---: |
| 发送端预哈希 hash-file | 301.91 MB/s，CPU 3.356 ms/MiB | **497.16 MB/s，CPU 2.058 ms/MiB** | **+64.7%**（CPU −38.7%） |
| 接收 recv 管线 | 250.96 MB/s，CPU 3.959 ms/MiB，main 93% | **422.61 MB/s，CPU 2.452 ms/MiB**，main 89% | **+68.4%**（CPU −38.1%） |
| 发送预哈希（实验性 Worker） | — | 363.01 MB/s，**main 0.022 ms/MiB（1%）** | 主线程 −99% |
| 接收（实验性 Worker，早前 run） | — | ~319.7 MB/s，**main 0.98 ms/MiB（~19%）** | 主线程 −85% |
| 发送 send 管线（热循环未改） | 2536 MB/s | 未变 | — |
| ≤8 MiB 三后端 probe | noble 308.8 / native subtle 2488.0 MB/s | **hash-wasm 522.7 MB/s** | 1.69× noble |

- 独立验证（verifier2）：9 MiB 230.3→323.1 MB/s（1.40×）、64 MiB 235.7→345.2 MB/s（1.46×）；复跑作者 harness：hash-file 240.3→464.6 MB/s、recv 159.1→283.7 MB/s（单 rep）、worker main-thread 4.006→0.042 ms/MiB（−99%）。
- **第二次干净重跑（宿主负载较低，绝对值整体更高；比例一致）**：baseline hash-file **301.9** / recv **251.0** / send **2536.0** MB/s；current hash-file-main **497.2（+65%）**、hash-file-worker 363.0（主线程 CPU **1%**）、recv-main **422.6（+68%）** MB/s。绝对值随宿主负载变化，倍率与主线程占比结论稳定。
- **Digest 等价性**：8,388,608 / 8,388,609 / 12,595,257 字节及 64 MiB 文件，noble / wasm 主线程 / wasm worker / 接收主线程 / 接收 worker 五种路径 digest 全部等于 `node:crypto` 参考值。
- 8 MiB 上限未变（代码审计 + 差分）；峰值 RSS/worker 4 MiB 在途上限受控。

### 3.3 残余风险与发布决策

- **Worker 卸载默认关闭（发布阻断）**：Node 接收 worker 场景存在**可复现 hang**（idle 0% CPU、无结果，单独 60 生命周期 repro 可过——根因未知）；且浏览器 e2e 未跑。因此默认走进程内 hash-wasm（已证明 +64.7%/+68.4%），Worker 仅作为 `VITE_HASH_WORKER=1` 的实验路径，并加 ≥16 MiB 尺寸门限（8–16 MiB worker 比进程内慢 ~27%）。根因修复 + 浏览器实测后可再评估默认开启。
- Worker 卸载用拷贝（transfer 会 detach 仍需落盘的数据）：verifier 代理测量 copy 路径峰值 +78.9 MiB vs transfer +8.2 MiB（约 9.6× 内存代价），实际每传输仅 1 worker + 4 MiB 在途，仍待浏览器实测。
- 两份 ~18 kB WASM payload（懒加载 chunk + worker chunk）；hash-wasm 成为构建期必需依赖（运行时失败可回退 noble）。
- 浏览器 Playwright e2e（Worker 主线程收益、100 MiB 真实传输）未在时间窗内完成——Node 等价测量已覆盖 CPU/吞吐，浏览器侧风险中等。

## 4. ⑤ 内存：分解、可达优化幅度与 −50% 不可达证明

（verifier2 独立研究，bench/verify2/mem-study.json，loadavg 2.5–2.8）

| 证据 | 数值 |
| --- | --- |
| 空 Node 26 进程 ps RSS 地板 | **57.5 MiB**（内部 rss 23.3 MiB；任何 V8/Node flag 无法降低） |
| WS 空闲 101 连接 / 1001 连接 | 61.8 / 80.8 MiB ps（约 21.6 KiB/连接） |
| WS 固定 10k msg/s：默认 → 最优 flag 组合 | 33.9 → 33.0 MiB 内部（**−2.7%**，吞吐不变） |
| HTTP 固定 5k rps：默认 → 最优 flag 组合 | 68.0 → 58.0 MiB 内部（**−14.7%**，吞吐 −0.2%） |
| HTTP 饱和：默认 → 激进 flags | 95.8 → 63.9 MiB（−33%）但吞吐 **−11.5%** |
| WS 饱和：默认 vs 激进 caps | 773.7 MiB@367k msg/s vs 44.4 MiB@18.6k msg/s（**−95% 吞吐换 −94% 内存**） |
| v1 基线峰值 vs −50% 目标 | WS 90.2 → 45.1 MiB（<57.5 地板，**不可能**）；HTTP 152.3 → 76.2 MiB（地板占目标 75.5%） |

**结论**：内存 −50% 在本运行时/负载下物理不可达；等吞吐下可做到的最优约 −2.7%（WS）/ −14.7%（HTTP）；任何更大幅度都以吞吐为代价。macOS ps RSS 与内部 rss 相差约 34–36 MiB（共享页），本表同时报告两者。

## 5. 目标判定矩阵（第二轮更新）

| 目标 | 第一轮 | 第二轮结果 | 证据 |
| --- | --- | --- | --- |
| 端到端握手 P99 | ~1.4 s（700 ms 量化） | **达成一个数量级改善：55.8 ms（作者 3 reps）/60.3 ms（独立验证）** | 23.4× P99 改善；模型 D1 +2 ms P99 −89.7% |
| 吞吐 ×10 | 未达成（单进程上限） | **结构性可达（9.8× 容量模型），同机实测 2.06×** | 5.33 µs/msg × 12 核 ≈ 2.25M msg/s；单 JS 路由 242k msg/s 上限；需专用核+L4 路由+非共置压测 |
| CPU −50% | 未达成（哈希受限） | **默认数据面 −38%~−39% CPU/MiB（sender/recv），未达 −50%**；实验性 worker 主线程 −85%~−99% | 默认：hash-file 3.356→2.058、recv 3.959→2.452 ms/MiB |
| 内存 −50% | 物理不可达 | **物理不可达（新增硬证据）** | ps 地板 57.5 MiB > WS 目标；等吞吐最优 −2.7%~−14.7% |
| 错误率 0 | 可测范围内达成 | 保持 | 全部矩阵/差分/30s soak 0 错误（686,845 请求） |

## 6. 修复/新增清单（PR2）

**代码（4 个文件 + 1 新文件 + 1 新脚本 + 依赖）**
1. `src/server/http-signaling.ts` — GET /signals 长轮询（`wait`，自适应节奏，无 wait 行为不变）
2. `src/server/signaling.ts` — 可选 shard 模式（码前缀、room→shard 钩子、query 串兼容；单进程默认不变）
3. `src/client/signaling.ts` — 长轮询客户端 + 旧服务端探测回退；WS join 追加 `?room=CODE`
4. `src/client/crypto.ts`、`src/client/session.ts`、`src/client/hash-worker.ts`（新）— hash-wasm 后端 + Worker 卸载 + 背压 + 回退
5. `scripts/cluster.mjs`（新）— 薄 TCP 路由 + worker 集群启动
6. `package.json` — `hash-wasm ^4.13.0`（MIT，懒加载，可回退）
7. 测试/证据：`bench/longpoll`、`bench/offload`、`bench/scale`、`bench/verify2`；`docs/perf/verification-round2.md`

**兼容性**：默认单进程/v1 客户端行为逐字节不变（35/35 + 27/27 差分 0 差异；非法 wait 忽略）；8 MiB cap、wire 格式、状态码、鉴权/限额不变。

## 7. 残余风险与未覆盖项

1. **长轮询 D1 读放大与 abort 语义**：node 适配器能在客户端断开时立即停止 held 请求（每握手 ~388 个中止请求），但 **Cloudflare Workers 是否对客户端断开暴露同样的 abort 语义尚未验证**——若不能，held 请求会在剩余 wait 内继续查询（最坏 ~10 s × 4/s）。需 staging 用真实 D1/Workers 复测。
2. **长轮询 D1 读放大**：等待窗每 held 连接 40 次查询/s（前 750 ms）→ 4 次/s；作者 harness 每握手语句 8.6→92，verifier 模型 11→11。需要产品按 D1 计费/配额决策；彻底解法是 DO/WS Hibernation 事件推送。
3. **10× 未端到端演示**：同机 loadgen+路由与 worker 争抢 12 核；需外部压测机 + ≥13 专用核 + L4 路由复制。cluster 30s soak 因过载未完成。
4. **浏览器 e2e 未跑**：① 长轮询只经 Node 客户端 bundle 验证；④ Worker 主线程收益为 Node 等价测量，100 MiB Chromium 实测缺失。
5. **Worker 拷贝内存**：每块一次 64 KiB 拷贝，峰值 +4 MiB 在途；浏览器内存实测待补。
6. **共享机噪声**：loadavg 2.5–13.7，高并发点（direct-8/12、router-8/12）为受污染下界；所有结论以低负载点/容量模型为准。
7. **长轮询在 Cloudflare Workers 的运行限制**：held 请求占用并发/时长配额（平台相关），部署前需按 plan 限额验证；Node harness 无法模拟。
8. **macOS ps RSS 与内部 rss 差异**（共享页 ~34–36 MiB）：内存结论同时给出两种口径。
9. **未推送远端**：无 gh/凭据，PR2 以本地分支 + patch + 描述交付。

## 8. 复现方法

```sh
npm ci
npx tsc --noEmit && npx vitest run tests/unit && npm run build && npm run build:sites

# ① 握手时间线（baseline=HEAD 前快照，after=当前；真实 client bundle）
bash bench/longpoll/build.sh
node bench/longpoll/run.mjs --label baseline --client bench/longpoll/.build/client-baseline.mjs ...
node bench/longpoll/run.mjs --label after    --client bench/longpoll/.build/client-after.mjs ...
# 独立验证
node bench/verify2/longpoll-diff.mjs && node bench/verify2/handshake-timeline.mjs

# ②③ 扩展曲线（worker 与 loadgen 独立进程）
node bench/scale/run-matrix.sh          # 产出 bench/scale/results/ws-*.json + ws-scaling.md/csv
node bench/scale/run-http.mjs --servers 1,4,8,12

# ④ 数据面
node bench/offload/run.mjs             # 产出 baseline/current 场景表
node bench/verify2/crypto-check.mjs    # digest 等价性

# ⑤ 内存研究
node bench/verify2/mem-study.mjs --out bench/verify2/results/mem-study.json
```

产物：`bench/*/results/*`、`docs/perf/verification-round2.md`、`docs/perf/PR2.md`、`docs/perf/round2-shortest-path.patch`。
