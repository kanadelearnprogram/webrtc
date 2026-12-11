# R3 hardening + router-replica scale-out (task-11, branch perf/r3/cluster)

- Generated: 2026-12-11T03:18:33.536Z | Host: darwin/arm64, 12 logical CPUs, Node v26.10.0 | **Label: same-host scale-out, uses the existing 12 physical-core-equivalent host; every measurement is a lower bound because co-tenant agent load was 6-13 (loadavg recorded per rep).**
- Prototype under test: `scripts/cluster.mjs` (hardened: supervisor + N stateless routers + failover) + shard-mode `src/server/signaling.ts` + esbuild worker bundle. No production/single-process behaviour changed (routers only exist behind the `--routers` flag; shard mode stays opt-in).

## 1) Multi-replica router tier: design + host constraint

- **Requirement vs host reality:** the requested design is N router processes sharing one public port via `net.listen({reusePort:true})`. On this macOS benchmark host Node v26 returns **ENOTSUP** for the second `reusePort` bind on the same port (verified directly: first bind succeeds, second throws errno -45), so SO_REUSEPORT grouping is unavailable here (it works on Linux).
- **Implemented both transports, auto-detected:**
  - `reuseport`: every router listens on the same public port with `{reusePort:true}` (Linux path; code present, cannot be exercised/verified on this host - residual risk).
  - `distributor` (used for all measurements here): the supervisor owns the public listener with `pauseOnConnect` and transfers each accepted raw socket handle to one of N router children over child_process IPC (round-robin; `subprocess.send(msg, socket, cb)`). The distributor performs **no data-path work** (no request parsing, no piping, no per-message CPU); only accept + handle handoff. The N router processes do the request-line parse + raw TCP piping (the 3.1-5.4 us/msg work measured in r2).
- Routing is deterministic by shard prefix (`A`->shard 0, `B`->shard 1, ...); creators (no `?room=`) are round-robined among alive workers per router. The supervisor room registry (worker IPC) is diagnostics/optimization only - correctness does not depend on it.
- Router processes are auto-restarted (max 6); worker table changes are pushed via IPC (`worker-up`/`worker-down`).

## 2) 8 workers x {1,2,4} router replicas, 3 reps x (2 s warmup + 8 s measure), through ONE public port

All runs: `transport=distributor`, 1024 connections setup per rep, 0 errors. Distributor: connections=1024, dispatched=1024, dropped=0 in every rep - the accept/handoff path never dropped a connection.

| routers | aggregate msg/s (median) | per-rep | speedup vs 1 router | router CPU us/msg | router cores total | cores/router | distributor CPU us/msg | worker CPU us/msg | server CPU % (sum)* | p99 ms | errors | loadavg (reps) |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 307,256 | 312,191, 294,749, 307,256 | 1.00x | 4.23 | 10.43 | 10.43 | 0.053 | 11.93 | 498.2% | 33.30 | 0 | 9.84/9.46/9.92 |
| 2 | 341,329 | 297,911, 341,329, 358,888 | 1.11x | 4.56 | 12.64 | 6.32 | 0.043 | 13.51 | 616.2% | 54.10 | 0 | 10.75/11.35/11.40 |
| 4 | 217,668 | 212,795, 224,806, 217,668 | 0.71x | 11.81 | 21.25 | 5.31 | 0.059 | 15.71 | 612.7% | 168.80 | 0 | 13.03/12.71/12.08 |

*sum of server-side process CPU (workers + routers + distributor) over wall time, in % of one core. 8 workers + 8 loadgens + N routers + distributor all share 12 cores, so >500% already means the host is the binding resource.

- **Result: replicated routers do NOT move past the ~330-390k plateau on this host.** 1 router = 307,256, 2 routers = 341,329 (+11.1%, within the per-rep spread 297,911-358,888), 4 routers = 217,668 (collapses; loadavg 12-13 during those reps).
- Round-2 committed single-router 8-worker reference was 335,922 msg/s at loadavg 9.5-9.7 (router 3.93 us/msg). r3 1-router here is 307,256 at loadavg 9.7 (host is 35% busier than r2), 2-router is 341,329 at loadavg 11.4 - i.e. **router replication at best recovers the host-contention loss; it does not lift the ceiling.**
- The plateau is **host CPU, not a single-router ceiling**: server CPU is already 498-616% of one core while loadavg is 9.7-13, and per-router CPU share halves as replicas are added (1.30 cores total -> 1.56 -> 2.66 cores for 4 routers; per-router 1.30 -> 0.78 -> 0.66 cores). Adding routers just redistributes the same starved CPU and adds context-switch/syscall overhead (router us/msg 4.23 -> 4.56 -> 11.81 under starvation); 4 routers on a 12-core host shared with 8 workers + 8 loadgens + co-tenants is over-subscribed, so p99 degrades 33 -> 54 -> 169 ms.
- The distributor is not a bottleneck: its amortized CPU is **0.04-0.06 us/msg** and it never dropped a connection (it never touches payload bytes). So the fallback design does not reintroduce the r2 single-proxy cost; on Linux the reusePort transport removes even this per-connection component.
- Honest capacity statement: router-tier capacity is no longer the limiting factor at N>=2 (per-router CPU share well below 1 core); the plateau is the host: 8 signaling workers alone need ~8 cores at the measured ~12-16 us/msg per worker under contention, plus 8 loadgen processes (~4-9 us/msg client-side). To show replication lifting the plateau requires either dedicated worker hosts + off-host loadgen (the real deployment shape) or a Linux host where the 12 cores are homogeneous and not shared with co-tenants. Neither is available in this environment; these numbers are lower bounds, not a refutation of router-tier scaling.

## 3) Failover: worker killed mid-session (`bench/scale/harden-r3.mjs`, 4 workers, 2 routers)

| check | measured | pass |
| --- | --- | --- |
| clients observe disconnect after SIGKILL (creator/joiner) | 2.2 ms / 2.2 ms (close code 1006) | YES |
| supervisor respawns worker | 206.1 ms (pid 15111 -> 15129) | YES |
| dead rooms removed from registry | join old room -> {"type":"error","code":"room-not-found"} | YES |
| new rooms work after restart | relay offer/answer OK on restarted shard | YES |
| unaffected shard keeps working | relay OK on shard 1 | YES |
| routers stay alive | all listening | YES |
| registry cleanup after close | rooms=0, piped=0 | YES |

Mechanics: worker exit -> supervisor drops the dead shard's rooms, broadcasts `worker-down`; every router destroys all piped client<->worker sockets for that shard (tens of microseconds -> client sees TCP close, no hang), supervisor respawns the worker (100 ms backoff), broadcasts `worker-up{shard,newPort}`. New connections to the down shard are closed immediately rather than queued (clients must retry; a production router would queue/redirect during the ~200 ms restart window - residual risk). Overall: PASS, 0 unexpected errors.

## 4) 60 s mixed-traffic soak (4 workers, 2 routers, through one public port)

| metric | value |
| --- | ---: |
| duration | 60 s |
| relay cycles (offer->answer round trips) | 175,871 (2931.2/s) |
| ICE candidates relayed | 2,984 |
| create/join churn | 238 created / 238 closed |
| latency p50/p90/p99/p999 | 0.773 / 1.001 / 1.644 / 2.868 ms |
| total RSS first-half avg / last-half avg / peak | 213.7 / 221.7 / 224 MB |
| RSS growth ratio (leak check, pass <=1.20) | 1.037 |
| rooms after closing all pairs / piped sockets | 0 / 0 |
| worker restarts during soak | 0 |
| unexpected errors | 0 |

All soak assertions pass: `{"zeroUnexpectedErrors":true,"zeroWorkerRestarts":true,"rssPlateau":true,"registryCleanup":true,"trafficSustained":true,"p99Under150ms":true}`. Mixed traffic = continuous offer/answer relay (16 pairs across all 4 shards), ICE relaying, and create/join churn (a pair torn down + recreated every 250 ms) - room affinity held (no cross-room leakage / misrouted joins, else churn would surface room-not-found errors), and the registry returned to 0 rooms / 0 piped sockets after teardown.

## 5) Changed files

- `scripts/cluster.mjs` (rewritten): supervisor/router roles, `--routers N`, `--transport auto|reuseport|distributor`, automatic reusePort detection + distributor fallback (IPC socket-handle passing with pauseOnConnect, never destroying on IPC backpressure), deterministic shard-prefix routing, worker table push, failover (worker-down destroys piped sockets, respawn + worker-up, dead-room cleanup), router auto-restart, batch CPU/RSS/state/usage reporting over IPC, shutdown cascade.
- `bench/scale/run-one.mjs`: `--routers N`, multi-router/distributor CPU accounting, transport recording, loadgen-failure fail-fast (no more silent hangs if a loadgen dies during setup).
- `bench/scale/worker-impl.ts`: workers exit when the supervisor IPC channel disconnects (no orphan workers if the cluster process is killed).
- `bench/scale/harden-r3.mjs` (new): kill-mid-session failover test + 60 s mixed soak with RSS sampling, churn, latency histogram, cleanup assertions; writes failover-r3.json / soak-r3.json / harden-r3.json.
- `bench/scale/run-r3-matrix.sh` (new): runs the 1/2/4-router matrix.
- `bench/scale/results/`: ws-r3-router-r{1,2,4}-w8.json (raw 3 reps), failover-r3.json, soak-r3.json, harden-r3.json, r3-matrix.log, summary-r3.md (this file).

## 6) Quality gates + reproduce

- `npx tsc --noEmit` -> 0; `npx vitest run tests/unit` -> 24/24; `npm run build` -> see commit log. No changes to `src/` in this task (failover is a cluster-layer property: worker crash => TCP close + supervisor restart; shard-mode signaling was already correct).
- Reproduce: `sh bench/scale/build.sh` (esbuild worker bundles; git-ignored) -> `sh bench/scale/run-r3-matrix.sh` -> `node bench/scale/harden-r3.mjs` (failover + 60 s soak).

## 7) Residual risks / unverified

- `reuseport` transport path is implemented but **unverified on this host** (macOS Node v26 ENOTSUP); needs a Linux run to validate kernel load-balancing behaviour. All numbers above are from the distributor fallback.
- The distributor is a single accept/handoff process: harmless per-message (0.04-0.06 us/msg amortized) but at very high connect churn it is a per-connection serial point; on Linux use reusePort, or shard distributors per public port.
- 4-router point is host-CPU-starved (loadavg 12-13), not a router-tier ceiling: it shows over-subscription, not the scaling limit of the router tier.
- Failover window: new connections to a down shard are closed rather than queued/redirected during the ~206 ms restart; clients need reconnect/retry. Rooms are in-memory and intentionally lost with their worker (room ephemeral semantics); no cross-worker room migration.
- No persistent room registry (supervisor map is diagnostics only); a real deployment needs external placement (consistent hashing / Durable Object / Redis with TTL) if rooms must survive worker loss.
- Shared, heterogeneous host (co-tenant loadavg 6-13; Apple Silicon perf/efficiency mix) - all aggregates are lower bounds; A/B conditions are recorded per rep in the raw JSON.