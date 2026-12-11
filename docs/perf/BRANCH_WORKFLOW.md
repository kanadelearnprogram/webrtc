# 分支工作流（每 subagent 一分支 → Lead 合并 → 推送 GitHub）

本仓库的性能工程工作按“每个 subagent 独立分支、Lead 负责合并与推送”的方式组织。
所有分支都以 main（f976bd7）或上一轮集成分支为基线。

## 分支一览

### 第 1 轮（commit 级修复 + 证据）
| 分支 | 负责人 | 内容 | 状态 |
| --- | --- | --- | --- |
| perf/r1/worker | bench-worker | D1 HTTP 信令热路径往返折叠（src/server/http-signaling.ts + bench/worker） | merged |
| perf/r1/ws | bench-ws | WS 信令基线 + 被否掉的 fast-path 证据（无 src 改动） | merged |
| perf/r1/dataplane | bench-dataplane | 数据面 CPU 上限测量（无 src 改动） | merged |
| perf/r1/verify | verifier | 独立差分/审计/soak + 内存结论（bench/verify, docs/perf/verification.md） | merged |
| perf/r1/integration | Lead | 合并以上 + 报告/PR/patch/地板工具 | ✅ 与 perf/core-api-p99 树一致 |
| perf/core-api-p99 | Lead（历史） | 第一轮原始线性分支（保留） | 保留 |

### 第 2 轮（最短路径 ①–⑤ 落地）
| 分支 | 负责人 | 内容 | 状态 |
| --- | --- | --- | --- |
| perf/r2/longpoll | longpoll | ① 长轮询 + 客户端协商（含 WS join 路由一行） | merged |
| perf/r2/offload | offload | ④ hash-wasm 流式 SHA-256（worker 卸载 opt-in） | merged |
| perf/r2/scale | scale | ②③ 分片信令原型 + 薄 TCP 路由 | merged |
| perf/r2/verify | verifier2 | 独立验证 + ⑤ 内存研究 | merged |
| perf/r2/integration | Lead | 合并以上 + 报告/PR2/patch/本文档 | ✅ 与 perf/round2-shortest-path 树一致（仅多本文档） |
| perf/round2-shortest-path | Lead（历史） | 第二轮原始线性分支（保留） | 保留 |

## 合并模型

    main (f976bd7)
     ├─ perf/r1/{worker,ws,dataplane,verify} ──► perf/r1/integration
     └─ perf/r2/{longpoll,offload,scale,verify} ──► perf/r2/integration

- 每个 subagent 只在自己的分支上提交自己负责的文件（写作用域隔离，无跨分支冲突）。
- Lead 用 git merge --no-ff 合并到集成分支，跑 tsc / vitest / build / build:sites 门禁后推送。
- 每个集成分支的树与其历史线性分支逐字节一致（可用 git diff --stat <linear> <integration> 验证）。

## 推送到 GitHub（当前被凭据阻塞）

远端：https://github.com/kanadelearnprogram/webrtc.git 。本机当前没有可用凭据（无 osxkeychain 条目、无 GITHUB_TOKEN、无 SSH key，且 SSH 22 端口被网络关闭），git push 返回：

    remote: No anonymous write access.
    fatal: Authentication failed for 'https://github.com/kanadelearnprogram/webrtc.git/'

具备凭据后，一条命令推送所有轮次分支：

    git push origin \
      perf/r1/worker perf/r1/ws perf/r1/dataplane perf/r1/verify perf/r1/integration \
      perf/r2/longpoll perf/r2/offload perf/r2/scale perf/r2/verify perf/r2/integration

凭据方式（任选其一）：
1. HTTPS PAT：git config --global credential.helper osxkeychain 后交互式 git push 一次，输入 GitHub 用户名 + Personal Access Token（repo 权限）；或
2. gh auth login（需安装 gh）+ gh auth setup-git；或
3. 提供可写 SSH key 并启用 ssh.github.com:443（当前 22 端口不可达）。

离线交付：~/webrtc-perf-rounds.bundle（git bundle 包含上述全部分支），可在有凭据的机器上：

    git clone <bundle> webrtc && cd webrtc && git push origin --all

### 第 3 轮（代码收尾）
| 分支 | 负责人 | 内容 | 集成分支 |
| --- | --- | --- | --- |
| perf/r3/worker-fix | offload | hash-worker 根因修复 + 产品加固 + Chromium e2e + 默认开启 | merged into perf/r3/integration |
| perf/r3/cluster | scale | 多 router tier（reusePort/distributor）+ failover + 60s soak | merged |
| perf/r3/push-do | longpoll | Durable Object WebSocket Hibernation 真推送 + long-poll 回退 | merged |
| perf/r3/verify | verifier2 | 独立验证（独立 harness/差分/审计） | merged（验证后） |

集成 tip：`perf/r3/integration`（基于 perf/r2/integration @ 5649e78）。

第 3 轮最终集成 tip：perf/r3/integration @ ed488fd（三个 feature 分支 + 独立验证分支全部 --no-ff 合并；独立验证结论 ACCEPT）。
