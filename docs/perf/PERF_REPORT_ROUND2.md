# 第二轮性能工程报告（最短路径 ①–⑤ 落地与实测）

- 仓库：webrtc-encrypted-transfer；分支 `perf/round2-shortest-path`（基于第一轮 `perf/core-api-p99` @ 2dbcda7）
- 第一轮结论：`docs/perf/PERF_REPORT.md`（P99 本地达标；10×/CPU−50%/内存−50% 不可达，已给硬证据与最短路径）
- 本轮目标（用户“继续”指令）：把最短路径中**在仓库内可实现**的部分真正落地并用实测证明；架构/扩展类原型明确标注“使用现有 12 核、无新增机器/云资源”。
- 环境：macOS Apple Silicon 12 核 / 16 GiB；Node v26.10.0；共享机器（记录 loadavg，前后同条件）
- 约束：协议/业务语义不变；单进程默认行为不变（新能力由 flags/参数启用）；每步 git commit

## 0. 结论摘要（TL;DR）

（FILL_TLDR）

## 1. ① 端到端握手延迟：Sites HTTP 信令长轮询/快速协商

**背景**：v1 单请求 P99 5.74→4.87ms，但客户端 700ms 轮询量化了端到端握手（first-offer P99 ~1.4s）。

（FILL_LONGPOLL）

## 2. ②③ 吞吐 10×：本机多核分片扩展原型

**背景**：v1 单进程 WS 230,915 msg/s（raw ws echo 上限 243,308 的 94.9%）；HTTP 32.9k rps。本轮用现有 12 核做分片扩展原型，验证 10× 的真实可达性与瓶颈。

（FILL_SCALE）

## 3. ④ 数据面 SHA-256 加速（Web Worker 卸载 + WASM 候选）

**背景**：v1 接收管线 233.8 MB/s，受 @noble/hashes JS SHA-256（264.8 MB/s）限制；哈希占接收 CPU 97%。目标：降低 CPU/MiB、提高接收吞吐，digest/协议/8MiB 内存上限不变。

（FILL_OFFLOAD）

## 4. ⑤ 内存：分解、可达优化幅度与 −50% 不可达证明

**背景**：v1 空进程 RSS 19.84 MiB / http server 20.09 MiB 为硬地板；负载 RSS 72–156 MB，−50% 不可达。本轮补充分解与最优化配置实测。

（FILL_MEMORY）

## 5. 目标判定矩阵（第二轮更新）

| 目标 | 第一轮 | 第二轮 | 证据 |
| --- | --- | --- | --- |
| 端到端握手 P99 | ~1.4s（700ms 量化） | （FILL_P99_VERDICT） | （FILL_P99_EVID） |
| 吞吐 ×10 | 未达成（单进程物理上限） | （FILL_TP_VERDICT） | （FILL_TP_EVID） |
| CPU −50% | 未达成（数据面哈希受限） | （FILL_CPU_VERDICT） | （FILL_CPU_EVID） |
| 内存 −50% | 物理不可达 | （FILL_MEM_VERDICT） | （FILL_MEM_EVID） |
| 错误率 0 | 可测范围内达成 | （FILL_ERR_VERDICT） | （FILL_ERR_EVID） |

## 6. 修复/新增清单（PR2）

（FILL_FIXES）

## 7. 残余风险与未覆盖项

（FILL_RISKS）

## 8. 复现方法

（FILL_REPRO）
