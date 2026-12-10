# 核心接口性能工程报告（证据链 / 根因 / 修复 / 回归）

- 仓库：webrtc-encrypted-transfer（main @ f976bd7）
- 性能分支：`perf/core-api-p99`
- 环境：macOS / Apple Silicon，12 核 / 16 GiB；Node v26.10.0（基准与回归同一台机器、同一时段交替运行）
- 约束：不改业务逻辑、不改协议/线上格式、不扩容、无停机；仅代码级修复

## 0. 结论摘要（TL;DR）

（FINAL_FILL_TLDR）

## 1. “核心接口”的定义与测量口径

本项目是“静态前端 + 信令服务 + P2P 数据面”，不存在传统 DB 业务后端。可被压测的“核心接口”有三组，本报告分别独立测量，避免用其中一组的漂亮数字掩盖另一组：

| 通道 | 核心接口 | 测量方式 |
| --- | --- | --- |
| A. 本地 WebSocket 信令（vite dev/preview 挂载 `/signal`） | `create` / `join` / `offer|answer|ice-candidate` 中继的端到端往返 | 真实 http+ws 服务（独立子进程）+ N 对 keep-alive 客户端，测逐消息 RTT 与饱和吞吐 |
| B. Sites Worker + D1 HTTP 信令（`/api/webrtc/rooms/*`） | create / join / relay POST / poll GET / leave | 真实 node:http 服务（独立子进程）+ node:sqlite 实现的 `SignalDatabase` 适配器（与部署 D1 语句语义一致）+ keep-alive 混合负载 |
| C. P2P 数据面（AES-256-GCM / SHA-256 / 发送窗口） | 每 MiB 端到端 CPU 处理吞吐、单块加解密吞吐 | Node 微基准（WebCrypto + @noble/hashes 与浏览器同实现），模拟 DataChannel 背压与累计确认 |

指标口径：
- P50/P90/P99/P999：客户端侧逐请求延迟，预热 2 s 后采样 ≥8 s；每种场景 3 轮取中位数。
- 吞吐：固定并发下的完成率（msg/s 或 req/s），以及在饱和点测最大稳定吞吐；比较时同一并发、同一负载组合。
- CPU：被压测服务进程 `process.cpuUsage()` 增量 / 墙钟时间，换算为 ms/请求（在固定 offered load 下测，避免“用更多 CPU 换吞吐”掩盖问题）。
- 内存：服务进程峰值 RSS（`ps -o rss=` 高频采样），并单列 V8 运行时底噪（见 §2）。
- 错误率：非预期响应（5xx / 协议错误 / 连接异常断开的计入端到端失败）/ 总请求。
- GC：`--trace-gc` 事件数 / 停顿时间；必要时 `--expose-gc` + `process.memoryUsage()`。
- 火焰图：`node --cpu-prof` 采样后按 self-time 聚合 Top-N；profile 文件随分支提交（bench/*/results）。

重要口径限制（诚实声明）：
1. 本仓库没有生产部署、没有线上流量入口、没有可访问的 APM/追踪后端（无 CI/deploy、无 Wrangler 远端凭据、无 TURN/负载均衡配置），因此“线上 P99”无法在本环境测量。本报告的 P99 均为**本机/本进程可复现的基线对比**；D1 真实网络 RTT 另用“建模场景”给出敏感性分析（§B）。
2. B 组用 node:sqlite 等价语句隔离“应用逻辑成本”；真实 D1 每次语句有网络往返（通常 ms 级），代码无法消除该物理下限，只能减少往返次数（本报告的修复重点之一）。
3. C 组在 Node 中跑与浏览器相同的 WebCrypto/@noble 实现，能定位 CPU 上限；真实传输吞吐还受 WebRTC/SCTP/网络限制，浏览器 e2e 不在本轮回归范围（时间预算内以 CPU 上限 + 现有 e2e 用例为证据）。

## 2. 与业务无关的物理/运行时下限（判定“达不到”的硬依据）

| 下限 | 实测值（同一台机器） | 含义 |
| --- | --- | --- |
| 空 Node 26 进程 RSS | **19.84 MiB**（`process.memoryUsage().rss`） | “内存 -50%”不能低于 V8 运行时底噪；服务进程启动后 ~20.09 MiB |
| 启动 http server 后 RSS | **20.09 MiB** | 同上；应用自身数据结构只占其余部分 |
| node:sqlite 单语句 | insert **0.94 µs** / select **0.45 µs**（2 万次，:memory:） | 应用层 SQL 成本远小于 HTTP/序列化；B 组瓶颈不在“SQL 慢” |
| loopback HTTP keep-alive 往返（n=2000） | p50 **23.4 µs** / p99 **79.8 µs** / p999 **119.4 µs** | 单机传输栈底噪；说明 B 组 P99 目标的上限由服务端排队/外部网络决定，而非业务代码 |
| WebSocket 单帧往返（echo，139 B，n=3000） | p50 **15.9 µs** / p99 **53.6 µs** / p999 **85.7 µs** | A 组信令 RTT 的物理下限；基线只要不在饱和区，单请求 P99 远低于 10 ms |
| 139 B 中继帧 JSON parse+stringify | **0.31 µs**（其中 parse 0.22 µs，stringify 0.15 µs） | 每消息应用 CPU 极小；10× 吞吐的瓶颈是 socket/框架/调度，不是 JSON |
| 原始 ws echo 吞吐上限（8 客户端、139 B、窗口 16） | **243,308 msg/s**（单进程单线程） | 任何“带解析与校验的单播中继”都不可能超过该物理上限；这是判定 10× 吞吐可行性的硬边界 |

推导要点：
- 应用层每消息 CPU 上限 ≈ 0.3 µs（JSON）+ 几十 µs 的框架/系统调用；单线程 Node 的 ws 路径实测上限约 24 万 msg/s（空转 echo）。若基线中继吞吐为 X，则 **吞吐倍数上限 ≈ 243k / X**；要得到 10×，X 必须 ≤ 24k msg/s，且修复后仍要保留解析+校验+单播给对端（实际可达上限显著低于 echo）。
- 单机 P99 < 10 ms 在未饱和时是“已满足”的：loopback+ws 底噪 p99 约 0.05 ms。真正高于 10 ms 的是**饱和排队**和**客户端 700 ms 轮询节拍**（见 §B/§C），不是服务端单请求处理。

## 3. 瓶颈证据链（按通道）

### A. 本地 WebSocket 信令

（A_EVIDENCE）

### B. Sites Worker + D1 HTTP 信令

（B_EVIDENCE）

### C. P2P 数据面

（C_EVIDENCE）

## 4. 根因排名（按影响排序，含定位方法与量化）

（ROOTCAUSE_FILL）

## 5. 修复清单（PR）

（FIXES_FILL）

## 6. 压测前后对比

（BEFORE_AFTER_FILL）

## 7. 目标达成判定与“为什么达不到”的硬证据

| 目标 | 判定 | 证据 |
| --- | --- | --- |
| 核心接口 P99 < 10ms | （GOAL_P99） | （GOAL_P99_EVID） |
| 吞吐 ×10 | （GOAL_TP） | （GOAL_TP_EVID） |
| CPU -50% | （GOAL_CPU） | （GOAL_CPU_EVID） |
| 内存 -50% | （GOAL_MEM） | （GOAL_MEM_EVID） |
| 错误率 0 | （GOAL_ERR） | （GOAL_ERR_EVID） |

### 7.1 最短路径（如果要真正达成全部目标）

（SHORTEST_PATH）

## 8. 残余风险与未覆盖项

（RISKS_FILL）

## 9. 复现方法

（REPRO_FILL）
