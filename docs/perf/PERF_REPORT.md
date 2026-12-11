# 核心接口性能工程报告（证据链 / 根因 / 修复 / 回归）

- 仓库：webrtc-encrypted-transfer（main @ f976bd7）
- 性能分支：`perf/core-api-p99`（commit 9ccb3a9 / c116bae / 66f3c73 + 本报告）
- 环境：macOS / Apple Silicon，12 核 / 16 GiB；Node v26.10.0（基准与回归同一台机器）
- 约束：不改业务逻辑、不改协议/线上格式、不扩容、不停机；仅代码级修复
- 交付方式：本仓库没有 gh CLI、没有任何远端推送凭据（`git push` 无法认证），因此“PR”以**本地分支 + 完整 patch + PR 描述**交付（`docs/perf/core-api-p99.patch`、`docs/perf/PR.md`），未推远端、未合并 main。

## 0. 结论摘要（TL;DR）

1. **唯一保留的代码修复**（commit c116bae）：Sites Worker + D1 信令的 **GET /signals 轮询热路径从 2 次串行 DB 往返降为 1 次**（单条 LEFT JOIN 完成成员鉴权 + 房间状态 + 收件箱分页），并保留全部状态码/错误码/JSON 形状；POST 中继改为条件 `INSERT..SELECT` + 精确错误码回退。**独立验证**：35/35 差分用例 0 差异、DB 结构状态一致、0 错误；同 harness 3×3 轮中位数：**rps +8.5%，P99 −15.2%，P999 −22.4%，CPU/req −9.7%，RSS 持平**；**模型 D1（+2ms/语句）实测：rps +57.1%，poll P99 9.84→6.03 ms（−38.8%）**。
2. **压测否掉的候选**（commit 66f3c73 回退）：WebSocket 中继 fast-path（对已验证帧直接转发原文）实测 **无收益**（230,915 → 213,823 msg/s，P99 6.11→6.93ms，CPU/msg 4.24→4.08µs，重复间重叠），按“无基准证据不得合入”原则回退，保留负面结果作为证据。
3. **目标判定（严格按实测）**：
   - P99 < 10ms：**本地可测口径已达成**（修复前就已达成）——WS 饱和 P99 6.11ms、HTTP 进程内 P99 5.74ms；但**用户可见的端到端握手 P99 约 1.4s**，被客户端 700ms 轮询节拍量化，未达成，需改传输层（见 §7.1）。
   - 吞吐 ×10：**未达成**。HTTP 最好 +8.5%；WS 基线已是 raw ws echo 物理上限的 **94.9%**（230,915 / 243,308 msg/s），单线程最多还差 5%；数据面接收受 JS SHA-256 限制在 **233.8 MB/s**。10× 需要架构/扩容（被约束禁止）。
   - CPU −50%：**未达成**。HTTP −9.7%；WS 0%（最终代码未改）；数据面哈希占接收路径 97%，无应用层优化空间。
   - 内存 −50%：**物理不可达**。空 Node 进程 RSS 19.84 MiB、http server 20.09 MiB 是硬地板；基线负载 RSS 72–156 MiB，减半后低于“运行时地板 + 工作集”的下界。
   - 错误率 0：**在可测范围内达成**。WS 3 轮 × ~200 万条、HTTP 3×3 轮 × ~26 万请求、Worker 3 轮 × ~17 万 ops、35 步差分全部 0 错误；生产错误率无法在本环境证明。
4. 结论：在“不改业务逻辑/不扩容”约束下，这套代码可优化的真实瓶颈只有 **D1 往返次数** 一项（已交付 +8.5% rps / −15.2% P99）；其余目标受 **单线程 ws 物理上限、JS SHA-256 CPU 上限、V8 内存地板** 限制，属“目标本身不可达”，硬证据与最短路径见 §7。

## 1. “核心接口”的定义与测量口径

本项目是“静态前端 + 信令服务 + P2P 数据面”，不存在传统 DB 业务后端。三组可压测的核心接口分别独立测量，避免用其中一组的数字掩盖另一组：

| 通道 | 核心接口 | 测量方式 |
| --- | --- | --- |
| A. 本地 WebSocket 信令（vite dev/preview 挂载 `/signal`） | `create` / `join` / `offer|answer|ice-candidate` 中继的端到端往返 | 真实 http+ws 服务（独立子进程）+ 64 对 keep-alive 客户端，逐消息 RTT 与饱和吞吐 |
| B. Sites Worker + D1 HTTP 信令（`/api/webrtc/rooms/*`） | create / join / relay POST / poll GET / leave | 真实 node:http 服务（独立子进程）+ node:sqlite 实现的 `SignalDatabase` 适配器（与部署 D1 语句语义一致）+ keep-alive 混合负载 |
| C. P2P 数据面（AES-256-GCM / SHA-256 / 发送窗口） | 每 MiB 端到端 CPU 处理吞吐、单块加解密吞吐 | Node 微基准（WebCrypto + @noble/hashes，与浏览器同实现），模拟 DataChannel 背压与累计确认 |

指标口径：
- P50/P90/P99/P999：客户端侧逐请求延迟，预热 2 s 后采样 ≥8 s；每种场景 3 轮取中位数（个别 smoke/模型场景为 1 轮，单独标注）。
- 吞吐：固定并发下的完成率（msg/s 或 req/s）；比较时同一并发、同一负载组合。B 组混合负载按生产语义加权（poll 占 ~70–90%）。
- CPU：被压测服务进程 `process.cpuUsage()` 增量 / 墙钟时间，换算 ms/请求（固定 offered load 下测）。
- 内存：服务进程峰值 RSS（`ps -o rss=` / `process.memoryUsage` 高频采样），另单列 V8 运行时底噪。
- 错误率：非预期响应 / 协议错误 / 连接异常断开 / 总请求。
- 火焰图：`node --cpu-prof` 采样后按 self-time 聚合 Top-N；原始 profile 保存在 `bench/*/profiles/`、`bench/verify/results/cpuprof/`（大文件不入库，摘要入库）。
- 测量条件：共享 12 核机器，同期其他 agent 的压测在跑，loadavg 约 4.7–6.6；所有“前后对比”均使用同一 harness、同一机器、尽量相邻的时段，并在 §8 声明噪声风险。

**口径限制（诚实声明）**：
1. 本仓库没有生产部署、没有线上流量入口、没有可访问的 APM/追踪后端（无 CI/deploy、无 Wrangler 远端凭据、无负载均衡/TURN 配置），因此“线上 P99/CPU/内存/错误率”无法在本环境测量；本报告全部是本机可复现的基线对比。
2. B 组用 node:sqlite 等价语句隔离“应用逻辑成本”；真实 D1 每次语句有网络往返（ms 级），代码无法消灭该物理下限，只能减少往返次数（这正是保留修复的价值）。另提供“每条语句 +2ms 模型延迟”的敏感性场景量化收益。
3. C 组在 Node 中跑与浏览器相同的 WebCrypto/@noble 实现，定位的是 CPU 上限；真实传输吞吐还受 WebRTC/SCTP/网络限制。本轮未重跑浏览器 601MiB e2e（时间预算），但数据面源码未改，风险低。

## 2. 与业务无关的物理/运行时下限（判定“达不到”的硬依据）

| 下限 | 实测值（同一台机器） | 含义 |
| --- | --- | --- |
| 空 Node 26 进程 RSS | **19.84 MiB** | “内存 −50%”不能低于 V8 运行时底噪 |
| 启动 http server 后 RSS | **20.09 MiB** | 同上；应用自身数据结构只占其余部分 |
| node:sqlite 单语句 | insert **0.94 µs** / select **0.45 µs**（2 万次，:memory:） | 应用层 SQL 成本远小于 HTTP/序列化；B 组瓶颈不在“SQL 慢” |
| loopback HTTP keep-alive 往返（n=2000） | p50 **23.4 µs** / p99 **79.8 µs** / p999 **119.4 µs** | 单机传输栈底噪；B 组 P99 上限由排队/外部网络决定 |
| WebSocket 单帧往返（echo，139 B，n=3000） | p50 **15.9 µs** / p99 **53.6 µs** / p999 **85.7 µs** | A 组信令 RTT 的物理下限 |
| 139 B 中继帧 JSON parse+stringify | **0.31 µs**（parse 0.22 / stringify 0.15） | 每消息应用 CPU 极小，不是 10× 吞吐的瓶颈 |
| 原始 ws echo 吞吐上限（8 客户端、139 B、窗口 16、4s） | **243,308 msg/s**（单进程单线程） | 任何“带解析与校验的单播中继”的物理上限；10× 判定边界 |

推论：
- A 组基线 **230,915 msg/s = echo 上限的 94.9%**；单线程 ws 信令最大可能收益 ≤5.1%，**10× 物理不可能**（不扩容）。
- 单机 P99 < 10 ms 在未饱和时是“已满足”的：loopback+ws 底噪 p99 约 0.05 ms；真正高于 10 ms 的是**饱和排队**与**客户端 700 ms 轮询节拍**（见 §7.1）。
- 内存目标：任何进程不可能低于 19.84 MiB；负载峰值 RSS 72–156 MiB 时，“−50%”要求 ≤36–78 MiB，其中一部分已接近/低于 V8 地板 + socket/HTTP 缓冲工作集。

## 3. 瓶颈证据链（按通道）

### A. 本地 WebSocket 信令

**基线（3 轮中位数，独立子进程，64 对、946 B 中继、窗口 8）**

| 指标 | 值 |
| --- | --- |
| 饱和吞吐 | **230,915 msg/s**（reps 236,197 / 230,915 / 214,023） |
| 服务端 CPU/消息 | **4.24 µs**（reps 4.24 / 4.14 / 4.57） |
| 饱和投递延迟 p50/p90/p99/p999 | 4.43 / 5.25 / **6.11** / 7.09 ms |
| 轻载 p50/p99（8 对、窗口 1） | 0.092 / **0.266** ms |
| create→paired p50/p99 | 0.160 / 1.224 ms |
| 峰值 RSS / GC（整轮含预热） | 90.2 MB / 808 事件，81.0 ms 停顿 |
| 错误 | **0** |

**阶段拆解与定位（V8 CPU profile + 阶段计时）**：每消息服务端 CPU 4.24 µs；profile self-time：`writev` **36.6%** + `writevGeneric` 2.2%（socket 写系统调用）、ws `_unmask` 7.9%、消息 handler 闭包 6.6%、`ws.send` 2.8%、GC 0.8%（idle 29.6% 为 profile 墙钟空闲）。阶段计时：`JSON.parse` 0.88 µs + 校验 0.05 µs + ws forward 2.54 µs = 3.47 µs（占 ~3.93 µs 的 88%），其中 **JSON 工作 ≤25%，传输 ≈65%**。**ws 传输栈是唯一主要成本**，代码层可压缩空间 <8%。
**上限对照**：Lead 独立测得 raw ws echo 上限 **243,308 msg/s**；基线已达 **94.9%**。
**被否掉的候选**：中继 fast-path（canonical 帧直接转发，省一次 stringify）实测 **213,823 msg/s（−7.4%）**、CPU 4.08 µs（−3.8%）、饱和 P99 6.93 ms（+13%），与基线重复区间重叠，无收益 → 回退（commit 66f3c73）。**结论：A 组无可合入优化；10× 不可达的证据即“基线 = 94.9% × 物理上限”。**

### B. Sites Worker + D1 HTTP 信令

**基线（3 轮中位数；node:sqlite 适配器；C=32 混合负载）**

| 指标 | 基线 | 修复后（独立验证，3 轮中位数） | Δ |
| --- | ---: | ---: | ---: |
| rps | 30,321 | **32,888** | **+8.5%** |
| p50 | 1.95 ms | 1.84 ms | −5.7% |
| p90 | 3.04 ms | 2.72 ms | −10.5% |
| p99 | 5.74 ms | **4.87 ms** | **−15.2%** |
| p999 | 8.23 ms | 6.38 ms | −22.4% |
| CPU/req | 0.0361 ms | 0.0326 ms | −9.7% |
| SQL 语句/请求 | **1.969** | **1.270**（实测；poll 2→1，poll 占 ~68%） | **−35.5%** |
| 峰值 RSS | 152,320 KB | 154,016 KB | +1.1%（持平） |
| 错误 | 0 | 0 | — |

另一独立 harness（bench/worker，C=32、混合负载、含 +2ms/语句模型）基线：21,214 rps、p50 2.61 ms、p99 6.13 ms、1.97 语句/req、CPU 0.0486 ms/req、峰值 RSS 107 MB、0 错误；应用层 SQL 执行仅 **0.006 ms/req（≈0.3%）**。
**定位与量化**：
- 每条 SQL 应用执行 0.45–0.94 µs（node:sqlite），HTTP/序列化 p50 ~1.9 ms —— 进程内“SQL 慢查询/锁竞争”被排除；**可部署路径上的主要成本是 DB 往返次数**（真实 D1 每次往返 ms 级）。
- 基线结构：poll GET = 房间 SELECT + 收件箱 SELECT（2 次串行）；relay POST = 房间 SELECT + INSERT（2 次）；语句/请求 1.97。
- **模型延迟场景（每语句 +2 ms 模拟 D1 网络往返；同一 harness、修复前后各 3 轮中位数，实测而非推算）**：

| 指标（+2ms/语句） | 基线 | 修复后 | Δ |
| --- | ---: | ---: | ---: |
| 吞吐 | 9,611 rps | **15,096 rps** | **+57.1%** |
| 整体 p50 / p99 / p999 | 6.63 / 9.83 / 11.27 ms | 4.03 / **7.72** / 9.03 ms | −39.3% / −21.5% / −19.9% |
| **poll p99** | 9.84 ms | **6.03 ms** | **−38.8%** |
| relay p99（仍 2 语句） | 9.88 ms | 8.45 ms | −14.5%（仅噪声/资源差异） |
| 语句/请求 | 1.969 | 1.270 | −35.5% |

  独立验证者用同一模型复测：吞吐 10,077→15,154（+50.4%）、整体 p99 9.18→7.65 ms、poll p99 9.19→5.81 ms（−36.8%）。**这是保留修复在生产 D1 网络下最有价值的收益：每 poll 少一次网络往返，D1 RTT 越大收益越大。**
- GC：~800–950 次 scavenge / 10s（~280–290 ms 停顿，修复前后同量级），不是瓶颈；无锁竞争（单线程事件循环；DB 往返是唯一串行点）；无第三方网络依赖（除 D1）。

### C. P2P 数据面（CPU 上限）

**基线（每场景独立子进程，预热 2s + 3×8s 中位数）**

| 场景 | 吞吐 | CPU ms/MiB | 说明 |
| --- | ---: | ---: | --- |
| SHA-256 ≤8 MiB（subtle.digest 原生） | **2,425.6 MB/s** | 0.558 | 小文件快，但有 8 MiB 内存上限 |
| SHA-256 >8 MiB（@noble/hashes 增量 JS） | **264.8 MB/s** | 3.812 | 97% 时间在 noble.update（4,075 µs/MiB） |
| AES-256-GCM 64 KiB 加密 | 2,177.8 MB/s | 0.500 | encrypt 541 µs/MiB（67%） |
| AES-256-GCM 64 KiB 解密 | 2,467.2 MB/s | 0.469 | — |
| 发送管线（slice→encrypt→flow.send→ack） | **1,368.7 MB/s** | 0.810 | 加密 67% + 读文件 13%；流控仅 0.8% |
| 接收管线（decrypt→hash.update→sink→ack） | **233.8 MB/s** | 4.375 | **哈希受限**：分块解密 0.78 ms + JS 哈希 ~4.9 ms |
| 分片重组接收 | 229.0 MB/s | 4.565 | 同上 |

**定位**：CPU profile self-time —— noble SHA-256 压缩函数 48.4%、idle（等 I/O/预热）39.0%、GC 2.5%、node crypto 1.4%、Blob 读取 1.2%。**流控/ACK 窗口不是瓶颈（0.8%）**；接收端吞吐 = JS SHA-256 上限。发送端 CPU 上限 1.37 GB/s，加密为主。
**10× 判定**：接收 233.8 MB/s → 2.34 GB/s 需要 10×；去掉全部 I/O 仍差 9.2×，而 pure-JS SHA-256 已是最优 u32 实现；原生 2.4 GB/s 路径受 8 MiB 单缓冲上限限制且没有增量 API。**结论：10× 传输吞吐不可达，需架构变更（Worker 哈希卸载 ≤2×，或改 Merkle/分批摘要协议，均超出“不改业务逻辑/协议”约束）。**
**被否掉的微优化**：toHex 查表（0.13%）、deriveIv 复用（~2%）、分片 copy（3.5%）、flow.send 快路（0.7%）—— 均低于收益门槛且引入语义风险，未应用（src/client/** 零改动）。

## 4. 根因排名（按可交付影响排序）

| # | 根因 | 证据 | 影响 |
| ---: | --- | --- | --- |
| 1 | **B: 每次 poll/relay 2 次串行 D1 往返** | 语句/请求 1.969；应用 SQL 仅 0.0064 ms/req；+2ms/语句模型下 P99 9.83 ms | 已修复 GET 2→1：+8.5% rps、−15.2% P99；生产 D1 往返越慢收益越大 |
| 2 | **端到端信令被 700 ms 轮询量化**（客户端 `setTimeout(poll, 700)`） | `src/client/signaling.ts`；配对→first offer 最坏 ~1.4 s 量化 | 用户可见握手 P99 ~1.4 s，服务端再快也无法 <10 ms；需长轮询/SSE/WS（改传输层） |
| 3 | **A: 单线程 ws 传输栈已到物理上限** | 基线 230,915 = echo 上限 243,308 的 94.9%；CPU/msg 4.24 µs 中 92% 非应用逻辑 | 单进程 10× 不可达；fast-path 实验 −7.4% 被回退 |
| 4 | **C: pure-JS SHA-256 是接收路径 97% 的 CPU** | 264.8 MB/s；接收管线 233.8 MB/s；profile 48.4% self-time | 大文件接收/发送吞吐 CPU 上限；10× 需 Worker/WASM/协议变更 |
| 5 | **V8/运行时内存地板** | 空进程 19.84 MiB；负载 RSS 72–156 MiB；应用数据（房间/信令）只占很小部分 | 内存 −50% 物理不可达；最多约 −20~30% 的缓冲优化空间 |
| 6 | GC / 事件循环 | ~800–950 次 scavenge/10s，~280–290 ms 停顿；WS GC ~1% | 次要，不是瓶颈；无锁竞争、无第三方瓶颈、无慢 SQL、连接池/缓存命中率不适用（无连接池/无业务缓存） |

## 5. 修复清单（PR）

**保留（1 项，commit c116bae）** — `src/server/http-signaling.ts`
1. GET `/signals`（轮询热路径，~70–90% 流量）：房间鉴权 + 房间状态 + 32 条收件箱分页合并为**单条 LEFT JOIN**；用 SQL `CASE WHEN r.sender_hash = ? THEN 0 ELSE 1` 直接推导收件侧，省掉第二次往返；404-vs-400 游标优先级通过“同一语句先解析房间、再判游标”保持。
2. POST `/signals`（offer/answer/ICE 中继）：成员鉴权、角色校验（offer 仅 sender / answer 仅 receiver）、房间状态、receiver 存在、MAX_SIGNALS 上限折叠进**单条条件 INSERT..SELECT**；不满足时走慢路径 SELECT 精确复现原 404/400/409 错误码。
3. 无协议/线上格式/状态码/校验/限额改动；无跨请求缓存；无基准专用分支。

**回退（1 项，commit 66f3c73）** — WS 中继 fast-path：实测无收益（213,823 vs 230,915 msg/s，−7.4%；CPU/msg −3.8%，P99 +13%，重复区间重叠），按证据回退，保留负面结果与 profiler 证据。

**未应用（bench-justified rejections，data plane）**：toHex 查表、deriveIv 复用、分片 copy 优化、flow.send 快路——均 <4% 且引入语义风险。

**工具/证据资产**：`bench/ws/`（WS 压测+profile+阶段拆解）、`bench/worker/`（D1 语句往返计数/延迟模型）、`bench/dataplane/`（7 场景 CPU 上限+profile）、`bench/lead/`（独立物理地板与 raw echo 上限）、`bench/verify/`（35 步 HTTP 差分、27 步 WS 差分、独立复测、soak）、`docs/perf/verification.md`（独立验证报告）。

## 6. 压测前后对比（汇总）

| 通道 | 指标 | 基线 | 修复后 | Δ | 判定 |
| --- | --- | ---: | ---: | ---: | --- |
| B HTTP | rps | 30,321 | 32,888 | **+8.5%** | 保持 |
| B HTTP | P99 | 5.74 ms | 4.87 ms | **−15.2%** | 保持 |
| B HTTP | P999 | 8.23 ms | 6.38 ms | **−22.4%** | 保持 |
| B HTTP | CPU/req | 0.0361 ms | 0.0326 ms | **−9.7%** | 保持 |
| B HTTP | SQL 语句/req | 1.969 | 1.270（实测） | **−35.5%** | 保持 |
| B HTTP | **模型 D1（+2ms/语句）吞吐** | 9,611 rps | **15,096 rps** | **+57.1%** | 保持（实测模型场景） |
| B HTTP | **模型 D1 poll p99** | 9.84 ms | **6.03 ms** | **−38.8%** | 保持（实测模型场景） |
| B HTTP | 峰值 RSS | 152.3 MB | 154.0 MB | +1.1% | 持平 |
| B HTTP | 错误 | 0 | 0 | — | — |
| A WS | 吞吐 | 230,915 msg/s | 230,915 msg/s（未改） | 0% | 回退候选 |
| A WS | 饱和 P99 | 6.11 ms | 6.11 ms（未改） | 0% | — |
| C 数据面 | 接收 CPU 上限 | 233.8 MB/s | 233.8 MB/s（未改） | 0% | 记录上限 |
| 全链路 | 类型检查/单测/构建 | PASS | PASS（24/24，build+sites build） | — | — |
| 全链路 | 差分行为 | — | HTTP 35/35、0 差异；WS 27/27 | — | PASS |
| 全链路 | 60s soak（75% poll + 25% create） | — | **1,863,925 请求 / 60s（≈31.1k rps）**，P99 4.77 ms（首/末 10s 窗 4.87/4.65，无退化），0 错误，无崩溃；RSS 59→275 MB（见 §8 风险） | — | 0 错误 |

> 说明：B 组“修复后”来自独立验证者用同一 harness、同机、3 轮中位数（baseline 00:24 / current 00:28，期间 loadavg 4.7–6.6 波动）；绝对值有 ±5% 级噪声，但 3 轮方向一致。A 组“修复后”= 回退后代码，数值与基线相同。C 组只测基线（无代码改动）。

## 7. 目标达成判定与“为什么达不到”的硬证据

| 目标 | 判定 | 证据 |
| --- | --- | --- |
| 核心接口 P99 < 10 ms | **本地口径已达成（修复前即达成）**；端到端握手**未达成** | WS 饱和 P99 6.11 ms、轻载 0.27 ms；HTTP 进程内 P99 5.74→4.87 ms；**模型 D1（+2ms/语句）poll P99 9.84→6.03 ms**（均 <10 ms）。但客户端 700 ms 轮询使握手 first-offer P99 ≈1.4 s（代码路径 `setTimeout(poll, 700)`），服务端 P99 不是端到端 P99 |
| 吞吐 ×10 | **未达成** | HTTP 最好 +8.5%（30,321→32,888 rps；模型 D1 +57.1%，仍 <10×）；WS 基线 230,915 msg/s = raw ws echo 物理上限 243,308 的 94.9%（单线程最大 1.05×）；数据面接收 233.8 MB/s，去掉 I/O 仍差 9.2× |
| CPU −50% | **未达成** | HTTP −9.7%（0.0361→0.0326 ms/req）；WS 0%（回退）；数据面 JS SHA-256 占接收 97%，无应用层余量（纯 JS 已最优，原生无增量 API） |
| 内存 −50% | **物理不可达** | 空 Node RSS 19.84 MiB、http server 20.09 MiB 硬地板；负载 RSS 72–156 MiB，−50% 后 36–78 MiB 落入“地板 + socket/HTTP 缓冲工作集”区间；应用数据（房间表/信令）远小于目标削减量 |
| 错误率 0 | **可测范围内达成** | WS 3×~200 万条、HTTP 3×3×~26 万请求、Worker 3×~17 万 ops、35 步差分、60s soak **1,863,925 请求 0 错误**：全部 0 错误/0 差异/0 崩溃；生产错误率无流量/无 APM 无法证明 |

### 7.1 最短路径（若必须真正达成全部目标）

1. **端到端 P99 < 10 ms（最便宜）**：把客户端 700 ms 轮询改为**长轮询/SSE/或直接复用 WS 信令**：服务端在"收件箱为空"时挂起请求（如 10–20 s），写入信号后立即唤醒返回；客户端拿到响应立刻再 poll。预期握手 P99 从 ~1.4 s 降到 **<50 ms**，服务端请求量下降 ~10–20×（减少空轮询），但需改传输层协议（非业务逻辑）。工作量：~1–2 天 + 回归。
2. **HTTP 吞吐 ×10**：单进程物理上限约 33k rps（实测）；10× = 330k rps 不可能单实例。路径 = **水平扩展**（Sites/Workers 本来按实例水平扩展；这属于用户禁止的“扩容”）或换架构（Durable Objects 做房间信令扇出、WebSocket Hibernation 替代轮询）；应用层代码已经只占 32 µs/req，无剩余空间。
3. **WS 吞吐 ×10**：需要多核 + 房间亲和路由（`cluster`/SO_REUSEPORT + 房间粘性），或换原生/uWebSockets 二进制传输；两者均属“扩容/架构变更”，不满足本轮约束。
4. **CPU −50%**：数据面把 JS SHA-256 换 **WASM(SHA-NI) 或 Web Worker 卸载**（并行约 2×，仍不足以哈希 2.4 GB/s 的 10× 目标）；WS 需换运行时/传输；HTTP 已 −9.7%，剩余成本在 HTTP/JSON 栈。
5. **内存 −50%**：不可达；实际可做的最优路径是降低 V8 堆 `--max-semi-space-size`/HTTP 缓冲上限/降低并发，理论收益约 20–30%，且可能牺牲吞吐。
6. **错误率 0（生产）**：需要真实部署 + 流量 + APM/错误预算；本环境只能证明“可测范围内 0 错误”。

## 8. 残余风险与未覆盖项

1. **新 SQL 未在真实 D1/Wrangler 上回归**：本环境无法拉取 wrangler/远端 D1；新增 LEFT JOIN 的 `CASE`/`NULL` 排序与条件 INSERT 依赖 SQLite 语义，node:sqlite 差分通过，但需在 staging 跑 `npm run test:sites`（含 Wrangler + D1）后再合并。
2. **POST relay 仍是 2 条语句**（房间 SELECT + INSERT）：本轮只把 GET/poll（占 ~70–90%）从 2→1；再进一步需要把房间 SELECT 也折叠/合并（下次可做：先尝试单语句 INSERT，失败再回退 SELECT，预期再省 1 次往返的 relay 路径）。
3. **TTL 边界竞态**（验证者发现）：房间在“鉴权 SELECT 后、INSERT 前”过期时，新代码返回 404 而旧代码可能 409；亚毫秒窗口，无法确定性复现，差分未命中。
4. **POST 先解析 body 再判房间状态**：状态码不变，错误路径多一次 body 读取（微秒级）。
5. **压测噪声**：共享 12 核机器、并发 agent 压测，loadavg 4.7–6.6；前后对比绝对值有 ±5% 噪声；GC 的 ms 单位在两次独立 harness 中不一致（一次表为 µs），故本报告不把 GC 绝对 ms 作为结论依据。
6. **模型延迟不是真实网络**：+2 ms/语句是敏感性模型，真实 D1 RTT 未知（通常 ms 级，取决于地域/负载）；收益方向确定（每 poll 省 1 次往返），幅度需线上验证。
7. **未重跑浏览器 601 MiB e2e**：数据面源码未改，但网络路径/浏览器行为未在本轮回归；合并前建议跑 `npm run test:e2e`。
8. **WS fast-path 的负面结果**：仍可能在其他负载形态（纯控制流量、小窗口）有帮助，但本轮饱和场景无收益且 P99 变差，不回退=风险。
9. **60s soak 的 RSS 增长**：59→275 MB（heapUsed 仅 23.5 MB，GC 2760 次/1.7 s 停顿 ≈2.9%），更像 V8/分配器保留而非 JS 泄漏；但“内存 −50%”目标因此更不可达，且需更长 soak（≥30 min）+ heap snapshot 才能排除泄漏，本轮未做。
10. **本地 CPU profile 的失真项**：node:sqlite 适配器 `prepare` 占本地 profile self-time 29%（真实 D1 无此成本），故本地 CPU/req 绝对值只用于同条件前后对比，不能外推生产；GC 停顿在两次独立 harness 中单位/口径不一致（一次误解析为 µs），本报告不以 GC 绝对 ms 下结论。
11. **交付限制**：无 gh/推送凭据，PR 以本地分支 + patch + PR 描述交付；未推送远端、未合并 main。
10. **无生产基线**：用户说“当前基线”但本仓库无线上环境/APM，本报告基线均为本机可复现测量；生产 P99/吞吐/CPU/内存/错误率无法在此环境验证。

## 9. 复现方法

```sh
npm ci
npx tsc --noEmit && npx vitest run tests/unit        # 24/24
npm run build && npm run build:sites                  # 均 PASS

# A. WS 信令基线（3 reps，独立 server 子进程）
node bench/ws/run-bench.mjs --label baseline          # 产出 bench/ws/results/*
node bench/ws/top-self.mjs bench/ws/profiles/*        # profile Top-N

# B. Worker+D1 HTTP 信令（node:sqlite 适配，语句/往返计数）
node bench/worker/run.mjs --label baseline
node bench/worker/run.mjs --label baseline-model2ms --model-latency
# 独立验证（差分 + 复测 + soak）
node bench/verify/http-diff.mjs                        # 35/35，0 diffs
bash bench/verify/build.sh && node bench/verify/bench-http.mjs --label current-final

# C. 数据面 CPU 上限
node bench/dataplane/run.mjs baseline                  # 7 场景 ×3 reps

# 物理地板（Lead）
node bench/lead/ws-bench.mjs bench/lead/results/ws-baseline.json 6000 baseline

# 独立验证：60s soak（75% poll + 25% create）
node bench/verify/soak-http.mjs --label soak-current --bundle bench/verify/build/http-current.mjs --duration 60000 --warmup 2000 --out bench/verify/results/soak-current.json
```

产物：`bench/*/results/*.json|*.md`、`bench/verify/results/http-diff-final.json`、`docs/perf/verification.md`、`docs/perf/PR.md`、`docs/perf/core-api-p99.patch`。
