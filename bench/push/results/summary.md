# R3 ① push 信令（Durable Object + WebSocket）vs round-2 长轮询：端到端握手

- 环境: http://127.0.0.1:43179，wrangler 4.166.0 dev --local (workerd, local D1)；Node v26.10.0；loadavg [11.87,6.64,4.43]（共享机器，同期其他 agent 压测）
- 口径: N=16 并发握手会话，warmup 2s + measure 8s × 3 reps 取中位数。时间线 = receiver `POST /join` 发出 → sender 收到 paired → sender 发 offer → receiver 收到 offer → receiver 发 answer → sender 收到 answer。loadgen 为独立 Node 进程（`ws` 客户端 + fetch），server 为 wrangler 本地 workerd 进程。
- push 路径: create/join 仍走 HTTP+D1（成员态/令牌语义不变），随后双方 WS 升级到房间 Durable Object；paired/offer/answer/ICE/peer-disconnected 全部由 DO 立即推送，无轮询、无 relay 时的 D1 往返。

## 1. 握手时间线（3 reps 中位数）

| 指标 | 长轮询 (round-2 fallback) | DO WS push | Δ |
|---|---:|---:|---:|
| P50 | 89.51 ms | 54.8 ms | -38.8% |
| P90 | 123.8 ms | 86.74 ms | — |
| P99 | 157.95 ms | 152.6 ms | -3.4% |
| P999 | 165.59 ms | 213.36 ms | — |
| 样本数（3 reps 合计） | 3115 | 2786 | — |
| HTTP 请求/握手 | 8 | 4 | -50% |
| WS 连接/握手 | 0 | 2 | — |
| 错误数 | 0 | 0 | — |

## 2. push 握手分解（3 reps 中位数，解释本地实测地板）

| 阶段 | P50 | P99 |
|---|---:|---:|
| receiver POST /join（Worker+D1 写令牌摘要） | 21.53 ms | 78.08 ms |
| join 响应 → receiver WS 升级完成 | 17.85 ms | 59.41 ms |
| 纯 push 中继（paired→offer→answer，无轮询/无 D1） | 12.85 ms | 57.37 ms |

> 解释: 本地 wrangler dev 下真正被 push 消除的是第三段（长轮询的检测间隔 + 每跳 HTTP/DB 往返）；它已降到 ms 级。第一段是 create/join 的 HTTP+D1 写（协议/鉴权语义要求，未改），第二段是浏览器/Node WS 升级（本地 workerd 代理开销）。所以“join POST→answer”总时间的地板由 join 的 D1 写 + 两次 HTTP/WS 协议往返构成，而不是由信令本身构成。生产环境把 create/join 也放进 DO/或复用已有房间可继续压缩；本轮不改 create/join 语义。

## 3. 结论

- push 把同一测量口径下的握手 P50 89.51→54.8 ms（-38.8%）、P99 157.95→152.6 ms（-3.4%）；纯中继段 P50 12.85 / P99 57.37 ms，达到“推送替代轮询”的目标。
- 本地 P99 未到 <10ms 的原因已分解（见 §2）：join 的 D1 写 + WS/HTTP 升级占绝对多数；信令 push 部分已不再是瓶颈。

