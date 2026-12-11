# perf(round3): default-on hash-worker offload, hardened cluster failover, Durable-Object push signaling

Follow-up to [PR2.md](PR2.md). Three feature branches merged with `--no-ff` into `perf/r3/integration`; each subagent owned its own branch/worktree.

## 变更

### ④ hash-worker: root cause proven + product hardened + default ON (perf/r3/worker-fix @ c4bfb21)
- 根因：第二轮 “可复现 hang” 是**基准 harness 泄漏**（recv 场景每次 64MiB 迭代创建 hasher 且从不 dispose；旧 verify 也不释放 worker）→ 173 个泄漏 Worker/MessagePort、RSS 3.7GB、0% CPU 停摆。
- 产品加固（`src/client/crypto.ts`）：`verify()` 终态并在 finally 终止 worker（幂等）；`fail()` reject 背压中的 credit/digest waiter（worker 死亡立即失败而非挂起）。
- 回归测试：`tests/unit/hash-worker-lifecycle.test.ts` 3 项 fail-before/pass-after。
- Chromium 100MiB A/B：digest 全等、0 错误；主线程任务 −89%（pre-hash）/ −62%（receive）。
- 默认开启（≥16MiB、feature-detect、in-process WASM 回退、4MiB 在途上限）；`VITE_HASH_WORKER=0` kill switch。

### ②③ cluster hardening (perf/r3/cluster @ f805174)
- `scripts/cluster.mjs`：`--routers N` 多 router tier；reusePort（Linux）+ distributor 自动降级（macOS 本机 ENOTSUP 实测）；确定性 shard 前缀路由；worker 表 IPC；router/worker 自动重启。
- 故障转移：kill worker → 客户端 2.2ms 感知断开、206.1ms 重启、死房间 404、registry/管道清理；60s soak 175,871 cycles、p99 1.644ms、RSS 平台化、0 错误。
- 结论：路由 tier 不再是天花板（每 router CPU 1.30→0.66 core），本机平台 = 宿主 CPU；复用/复制路由不提升同机平台。

### ① Durable Object WebSocket push signaling (perf/r3/push-do @ ac66d3b)
- `src/server/room-do.ts`（新，WebSocket Hibernation 即时 relay/TTL alarm）、worker 路由 `/ws?token=`（D1 token 校验后转发 DO）、`wrangler.sites.jsonc` ROOMS binding + migration；客户端 `openSitesSignaling` push 优先 + 长轮询回退。
- 本地 wrangler 验证：sites Playwright 3/3（1MiB 加密传输经 push、WS 阻断回退）；N=16：P50 89.51→54.80ms，P99 157.95→152.60ms，requests 8→4+2WS；pure relay P50 12.85ms。
- <10ms 未达：瓶颈是 create/join HTTP+D1 写（21.5ms）+ WS upgrade（17.9ms），下一步 create/join 移入 DO。

### 集成决策
- worker offload 默认开启（依据根因+e2e）；文档/门禁见 `PERF_REPORT_ROUND3.md`。
- 门禁：tsc PASS、vitest **27/27**、build、build:sites 全 PASS。

## 兼容性 / 风险
- 默认行为不回归；8MiB cap/wire/digest 不变；cluster 与 WS push 均在 flags/环境探测后启用，单进程/长轮询回退保留。
- 残余：reusePort Linux 路径未验证；distributor 单 accept 串行点；failover 206ms 窗口关闭新连接；DO 重复同角色 socket、休眠计数重置、无生产 D1/Workers 实测；worker 中途崩溃可重试不可恢复。
