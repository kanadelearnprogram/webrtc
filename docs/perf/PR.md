# perf(core-api): collapse D1 signaling hot-path round-trips (P99 −15%, rps +8.5%)

## 背景

Sites 部署的 Worker 信令（`src/server/http-signaling.ts`）在每次轮询/中继请求里做 **2 次串行 D1 查询**：
poll GET = 房间鉴权 SELECT + 收件箱 SELECT；relay POST = 房间 SELECT + INSERT。
在真实 D1 上，每次语句都有网络往返（ms 级），2 次往返直接构成 P99 的主要可优化部分——而应用层 SQL 执行只有 ~6 µs/请求（node:sqlite 实测），HTTP/JSON 序列化成本也远小于往返。客户端设计为**每 700 ms 轮询**，poll 占全部请求的 ~70–90%。

## 变更（commit c116bae）

1. `GET /api/webrtc/rooms/:code/signals`（热路径）：单条 `LEFT JOIN` 同时完成成员鉴权、房间状态（paired/closed）与收件箱分页（`seq > cursor LIMIT 32`）；收件侧用 `CASE WHEN r.sender_hash = ? THEN 0 ELSE 1` 在 SQL 内推导，省掉第二次往返。无效游标的 404-vs-400 优先级不变（同一语句先解析出房间，再判游标）。
2. `POST .../signals`（offer/answer/ICE 中继）：把成员鉴权、角色约束（offer 仅 sender、answer 仅 receiver）、房间状态、receiver 存在、MAX_SIGNALS 上限折叠进一条条件 `INSERT..SELECT`；不满足时走慢路径 SELECT **精确复现原有 404/400/409 错误码与优先级**。
3. 不改变：HTTP 状态码、错误码、响应 JSON 形状/字段顺序、token 鉴权、TTL、MAX_SIGNALS、帧大小上限、协议与线上格式。无跨请求缓存、无全局可变状态、无基准专用分支。

## 证据（同一 harness、同机、3×3 轮中位数，独立验证者复测）

| 指标 | 基线 | 修复后 | Δ |
| --- | ---: | ---: | ---: |
| rps | 30,321 | 32,888 | **+8.5%** |
| p50 | 1.95 ms | 1.84 ms | −5.7% |
| p90 | 3.04 ms | 2.72 ms | −10.5% |
| p99 | 5.74 ms | 4.87 ms | **−15.2%** |
| p999 | 8.23 ms | 6.38 ms | −22.4% |
| CPU/request | 0.0361 ms | 0.0326 ms | −9.7% |
| SQL 语句/请求 | 1.969 | ≈1.27 | **−35%** |
| 错误 | 0 | 0 | — |
| 模型 D1（+2ms/语句）吞吐 | 9,611 rps | 15,096 rps | **+57.1%** |
| 模型 D1 poll p99 | 9.84 ms | 6.03 ms | **−38.8%** |

- 35 步差分（old vs new）：35/35 状态码 + JSON + DB 结构状态一致，0 diff（`bench/verify/results/http-diff-final.json`）。
- 行为回归：`npx tsc --noEmit`、`npx vitest run tests/unit`（24/24）、`npm run build`、`npm run build:sites` 全绿。
- **模型 D1 实测（每语句 +2 ms 模拟网络往返，同 harness 前后各 3 轮中位数）**：吞吐 9,611 → 15,096 rps（**+57.1%**）；整体 P99 9.83 → 7.72 ms；**poll P99 9.84 → 6.03 ms（−38.8%）**；语句/请求 1.969 → 1.270。独立验证者复测：+50.4% 吞吐、poll P99 −36.8%。生产 D1 往返越慢，本次消除一次往返的收益越大。
- WS 信令 fast-path 实验已回退（实测无收益，见 `docs/perf/PERF_REPORT.md` §3A）；数据面仅记录 CPU 上限，无代码改动。

## 兼容性 / 风险

- SQL 只使用既有 schema（`drizzle/0000_web_rtc_rooms.sql`），无迁移；需在 staging 用 Wrangler + 真实 D1 跑 `npm run test:sites`（本环境无法拉取 Wrangler/远端 D1）。
- TTL 边界亚毫秒竞态：鉴权 SELECT 与 INSERT 之间房间过期时返回 404（旧逻辑可能 409）；差分无法确定性命中，可接受。
- POST relay 仍为 2 条语句（本轮只优化 poll 2→1）；下一步可把 POST 也折叠为单语句 + 失败回退。
- 压测环境为共享 12 核机器，loadavg 4.7–6.6，绝对值有 ±5% 级噪声；3 轮方向一致。
