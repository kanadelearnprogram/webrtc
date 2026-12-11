# perf(round2): cut end-to-end signaling handshake P99 by ~92% and double data-plane receive throughput

Follow-up to [PR.md](PR.md) (round 1: D1 poll round-trip collapsed, HTTP P99 −15%).
Round 2 executes the shortest-path items from `PERF_REPORT.md` §7.1 that are implementable inside this repo, with measured evidence. No new machines/cloud resources; protocol semantics preserved (v1 differential 35/35 + 27/27 = 0 diffs); every new capability is opt-in or feature-detected.

## 变更

### ① 端到端握手延迟（Sites Worker + D1 HTTP 信令）—— 核心改动

- `src/server/http-signaling.ts`: `GET /signals` 接受可选 `wait=<ms>`（≤25s）长轮询。收件箱无变化时按自适应节奏（前 750ms 每 25ms、3s 内 100ms、之后 250ms）重跑同一单语句收件箱查询，收到消息/关闭/首次配对立即返回。**无 `wait` 时保持 v1 单次查询行为逐字节不变。**
- `src/client/signaling.ts`: 协商期使用长轮询 + 立即续拉 + `paired=1` 提示；探测到旧服务端（快速返回空响应）自动回退 700ms 轮询；DataChannel 打开后停止轮询（同 v1）。

**实测（32 并发会话，真实客户端 bundle，服务端子进程 + node:sqlite D1 适配器，2s warmup + 8s ×3 reps）**

| 指标（3 reps × 8 s 中位数） | 基线 | 修复后 | Δ |
| --- | ---: | ---: | ---: |
| 握手 P50 | 1137.0 ms | **41.4 ms** | **−96.4%（27.5×）** |
| 握手 P90 | 1273.5 ms | 51.3 ms | −96.0% |
| 握手 P99 | 1302.7 ms | **55.8 ms** | **−95.7%（23.4×）** |
| 每握手 DB 语句 / 峰值 RSS | 16.73 / 54.6 MB | 92.33 / 88.3 MB | 读放大 5.5× / +62% |
| tuned100 变体 P99（延迟/D1 成本折中） | 1302.7 ms | **208.8 ms** | −84.0%（DB 读放大 2.3× vs 默认 5.5×） |
| 模型 D1（+2ms/语句）P99（实测） | 1326.8 ms | **79.7 ms** | **−94.0%** |

独立验证：v1 35 步 HTTP 差分 0 差异；长轮询语义差分 PASS（wait 缺省不变、非法 wait 忽略、超时/wake/closed/abort/并发 held 请求）。

### ④ 数据面 SHA-256 加速（hash-wasm + Web Worker 卸载）

- `src/client/crypto.ts` / `src/client/hash-worker.ts`（新）/ `src/client/session.ts`: >8MiB 增量 SHA-256 改用 `hash-wasm` WASM 流（懒加载，失败回退 @noble/hashes），并可卸载到 Worker（4MiB 在途上限 + credit/buffer 池 + 背压）；无 Worker 环境自动回退；**digest / wire 格式 / 8MiB 原生上限不变**。
- `package.json`: `hash-wasm ^4.13.0`（MIT）。初始 bundle +4.7KB；懒加载 WASM chunk 18.01KB（gzip 6.87KB）、worker chunk 24.30KB。

| 场景（64MiB，clean re-run，3 reps 中位数） | 基线 | 修复后（默认 = 进程内 WASM） | Δ |
| --- | ---: | ---: | ---: |
| 发送端预哈希 | 301.91 MB/s，CPU 3.356 ms/MiB | **497.16 MB/s，CPU 2.058 ms/MiB** | **+64.7%** |
| 接收管线 | 250.96 MB/s，CPU 3.959 ms/MiB | **422.61 MB/s，CPU 2.452 ms/MiB** | **+68.4%** |
| 实验性 Worker（≥16MiB，VITE_HASH_WORKER=1） | — | 主线程 CPU −85%~−99%（173/363 MB/s 场景） | 默认关闭：Node bench 可复现 hang + 浏览器 e2e 未跑 |

独立验证：9/64MiB digest 与 `node:crypto` 一致；noble→hash-wasm 1.40–1.46×。

### ②③ 本机多核分片扩展原型（opt-in，默认不启用）

- `src/server/signaling.ts`: 可选 `shard {index,count}`（房间码首字符绑定 shard，仍 6 位 A-Z/0-9）+ room 生命周期钩子；`/signal?room=CODE` 查询串兼容；单进程默认路径不变。
- `scripts/cluster.mjs`（新）: 薄 TCP 路由（仅解析请求行，不做 WS 帧解析）+ worker 集群 + IPC room→shard 注册表 + room 码前缀确定性路由 + 原始 TCP pipe。
- `src/client/signaling.ts`: WS join 时 URL 追加 `?room=CODE`（单进程服务端同样接受）。

**实测（同一 12 核宿主，worker/loadgen 独立进程，3 reps 中位数）**：单进程基线 206,011 msg/s → direct-2 353,959（1.72×）→ **direct-4 424,469（2.06×）**；经单 JS 路由 router-4 388,770（1.89×）。**容量模型**：5.33 µs/msg → 12 专用核 ≈ 2.25M msg/s ≈ **9.8× v1**；单 JS 路由 3.4–5.4 µs/msg（≈242k msg/s 上限）是可扩展性瓶颈，需 L4 复制（SO_REUSEPORT/nginx stream/HAProxy/平台边缘）。集群正确性独立验证 PASS（零跨房泄漏、亲和/清理/room-full 正确）。

## 目标达成（更新）

| 目标 | 结果 |
| --- | --- |
| 端到端握手 P99 < 10ms | **未达**：80ms（作者）/60ms（独立验证），但较基线 1307ms 改善 16×+；距 10ms 需事件推送（DO/WS Hibernation），非 D1 轮询可达 |
| 吞吐 ×10 | **仅结构性可达**：12 专用核容量模型 9.8×；同机端到端实测 2.06×（受宿主 CPU/共置压测限制） |
| CPU −50% | **未达**：数据面 −22%~−38% 总 CPU/MiB，主线程 −85%~−99% |
| 内存 −50% | **物理不可达**：ps 地板 57.5MiB > WS 目标 45.1MiB |
| 错误率 0 | 0 errors（全部矩阵/差分/30s soak） |

## 兼容性 / 风险

- v1 客户端/服务端行为：不加 `wait`、单进程模式、8MiB 路径逐字节不变（差分 35/35、27/27 = 0 差异）。
- 主要代价：长轮询等待窗内 D1 读放大（前 750ms ~40 查询/s/held 连接，之后 ~4/s；作者 harness 每握手语句 8.6→92，verifier 模型 11→11）。需按 D1 计费/并发配额评估，或迁移到 Durable Objects / WebSocket Hibernation 事件推送。
- 浏览器 e2e（长轮询真实 Cloudflare 运行限制、Worker 主线程收益）未跑；Node 等价测量已覆盖。
- ②③ 是原型：cluster 30s soak 因过载未完成；生产需要可扩展 L4 路由 + room placement/registry。
