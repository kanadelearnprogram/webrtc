# ① Sites Worker + D1 HTTP 信令：长轮询/快速协商端到端握手延迟（baseline vs after）

- 生成时间: 2026-12-11T02:49:37.165Z；node v26.10.0
- 口径: N=32 并发握手会话；server 在独立子进程（node:http + node:sqlite D1 适配器；语句/往返/CPU/持有连接由 server 自报），loadgen 在另一进程并使用**真实客户端 bundle**（baseline = git show HEAD:src/client/signaling.ts，after = 当前 src/client/signaling.ts），经 AsyncLocalStorage fetch shim 驱动。warmup 2s + measure 8s × 3 reps 取中位数；create 后 100–400ms 才 join（模拟自动化/快速 join）；answer 后保持 1000ms 尾部轮询模拟 DataChannel 建立前协商，再关闭两端。
- 时间线定义: receiver POST /join 发出 → sender 收到 paired → sender POST offer → receiver 收到 offer → receiver POST answer → sender 收到 answer。
- 共享 12 核机器，loadavg [4.03,6.2,4.33]（同期其他 agent 压测）；前后同 harness、同机器、相邻时段。

## 1. 端到端握手时间线（3 reps 中位数）

| 指标 | baseline (700ms 轮询) | after (长轮询) | Δ |
|---|---:|---:|---:|
| 握手 P50 | 1136.99 ms | 41.43 ms | -96.4% |
| 握手 P90 | 1273.48 ms | 51.34 ms | -96% |
| 握手 P99 | 1302.69 ms | 55.76 ms | -95.7% |
| 握手 P999 | 1302.69 ms | 57.14 ms | -95.6% |
| 握手/秒（闭环节奏） | 12.01 | 24 | +99.8% |
| 样本数（3 reps 合计） | 288 | 576 | — |
| 错误数 | 0 | 0 | — |

## 2. 代价（同一测量窗口，按完成的握手归一化）

| 指标 | baseline | after | Δ |
|---|---:|---:|---:|
| server HTTP 请求/握手 | 13.4 | 10.03 | -25.1% |
| DB 语句/握手 | 16.73 | 92.33 | +451.9% |
| 长轮询请求/握手 | 0 | 6.01 | — |
| 轮询 GET/握手 | 8.81 | 6.02 | — |
| 同时持有请求峰值 | 0 个 | 64 个 | — |
| 同时持有请求均值 | 0 个 | 57.75 个 | — |
| server CPU ms/握手 | 3.58 | 3.96 | +10.6% |
| server CPU 占单核 | 4.31 % | 9.5 % | +120.4% |
| 峰值 RSS | 54.6 MB | 88.28 MB | +61.7% |
| 被客户端中止的持有请求/握手 | 0 | 388 | — |
| GC 事件/秒 | 3.3 | 4.6 | — |

> 诚实说明：after 的 DB 语句/握手 +451.9%。原因是长轮询在持有请求期间按 25/100/250ms 阶梯重复执行同一条 inbox 语句；基线把同样的等待摊成每 700ms 一次 HTTP 请求（每次 1 条语句）。本测量把 answer 后的 1s 尾部协商也计入（两方案同口径），这是语句数的主要来源；真实部署 DataChannel 打开后立即 stopPolling，尾部成本与协商时长成正比。

## 3. 调参对照（同一 harness；1 rep × 8s）

| 配置 | 握手 P50 | P90 | P99 | 样本 | 请求/握手 | 语句/握手 | CPU ms/握手 | 错误 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline（700ms 轮询） | 1136.99 | 1273.48 | 1302.69 | 288 | 13.4 | 16.73 | 3.58 | 0 |
| after 默认（25/100/250ms 阶梯） | 41.43 | 51.34 | 55.76 | 576 | 10.03 | 92.33 | 3.96 | 0 |
| after-tuned100（100ms 常数，3s 后 250ms） | 161.12 | 195.84 | 208.81 | 170 | 10.15 | 39.02 | 7.9662 | 0 |
| after 客户端 + 旧 server（回退 700ms） | 1161.68 | 1277.07 | 1302.11 | 96 | 14.72 | 18.05 | 6.8262 | 0 |
| 旧 client + after server（无 wait，同 v1） | 1173.04 | 1275.83 | 1306.88 | 96 | 13.39 | 16.72 | 6.954 | 0 |

> tuned100 为 bench-only 变体（对 .build/http-after.mjs 常量做 sed：25ms→100ms、快档窗口 750ms→3000ms，不改 src）；默认配置的语句成本主要来自 25ms 快档，若 D1 成本敏感推荐 100ms 常数：语句/握手约 39（2.3× baseline）、P99 约 209ms（仍 6.2× 优于 baseline），延迟-成本可调。

## 4. 模型 D1（每条语句 +2ms 网络往返；1 rep × 8s）

| 配置 | 握手 P50 | P90 | P99 | 样本 | 语句/握手 | 错误 |
|---|---:|---:|---:|---:|---:|---:|
| baseline +2ms/语句 | 1161.22 | 1298.95 | 1326.81 | 96 | 16.48 | 0 |
| after +2ms/语句 | 56.57 | 71.69 | 79.71 | 192 | 85.39 | 0 |

## 5. 正确性 / 回归证据

- 35 步 HTTP 差分（v1 HEAD vs after，不带 wait 的路径）：35/35，0 diff，metaDiffs=[]，PASS（bench/verify/http-diff.mjs；结果 results/http-diff.json）。
- 独立验证者 verifier2 的长轮询语义差分（no-wait 立即返回、invalid wait 忽略且 JSON 形状不变、wait 超时 ~wait 返回同 body、消息/配对/关闭提前唤醒、未读消息不持有、abort 可结算、50 个持有请求不阻塞 create）：全部 pass（bench/verify2/longpoll-diff.mjs；结果 results/longpoll-diff.json）。
- 旧 server + 新 client：首个空响应远快于请求的 wait，客户端判定 server 不支持 wait 并回退 700ms 轮询，握手正确完成且 0 错误（见 §3）。
- 新 server + 旧 client：不带 wait 时服务端走与 v1 完全相同的单查询路径（35 步差分 0 diff），旧客户端行为不变。
- npx tsc --noEmit PASS；npx vitest run tests/unit 24/24 PASS。

## 6. 结论与建议

- 端到端握手 P50/P99 从 1136.99 / 1302.69 ms 降到 41.43 / 55.76 ms（27.4× / 23.4×），达到一个量级以上；剩余延迟 = 3 个状态跳变（paired/offer/answer）的检测间隔（25ms 档）+ HTTP/DB 往返。
- 代价：DB 语句/握手 16.73 → 92.33（+451.9%）；同时持有请求峰值 64（≈2×N，两侧各 1 个长轮询）；HTTP 请求/握手 13.4 → 10.03（基本持平），CPU/握手 3.58 → 3.96 ms（吞吐 12.01 → 24 握手/s，CPU 占单核 4.31% → 9.5%）。
- 推荐：默认 25ms 快档只覆盖每次持有的前 750ms（覆盖快速 join 窗口），随后 100ms→250ms 降档；D1 成本敏感时用 tuned100（100ms 常数）：语句/握手约减半，P99 仍约 208.81 ms。空房间长时间等 join 是最坏成本场景（750ms 后降档、上限由 wait 与客户端 10s wait 约束）。
- 残余风险：Workers 运行时对客户端断开后持有请求的感知不确定（若不能像本 node 适配器那样 abort，服务器会在剩余 wait 内继续查询；本测量每握手 388 个持有请求被中止后 server 立即停止）。模型 +2ms/语句下 after 绝对延迟增加但相对优势保持；需在 staging 用真实 D1/Workers 复测。

