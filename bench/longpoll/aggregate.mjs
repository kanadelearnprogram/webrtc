import { readFileSync, writeFileSync, readdirSync } from "node:fs"

const R = "bench/longpoll/results/raw/"
const O = "bench/longpoll/results/"
const read = (p) => JSON.parse(readFileSync(p, "utf8"))
const median = (xs) => { const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor(s.length / 2); return +(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2).toFixed(2) }
const reps = (prefix) => readdirSync(R).filter((f) => f.startsWith(prefix + "-rep") && f.endsWith(".json") && !f.includes("model")).sort().map((f) => read(R + f))
const one = (label) => read(R + label + ".json")
const keys = ["handshake.p50","handshake.p90","handshake.p99","handshake.p999","handshake.mean","handshake.perSec","client.pollsMedian","client.requestsMedian","server.requestsPerHandshake","server.statementsPerHandshake","server.waitsPerHandshake","server.pollsPerHandshake","server.heldPeak","server.heldAvg","server.cpuMsPerRequest","server.cpuMsPerHandshake","server.cpuPctOfOneCore","server.peakRssMb","server.abortedRequests","gc.perSec"]
const get = (j, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), j)
const summarize = (runs) => {
  const out = { count: runs.length, labels: runs.map((r) => r.label) }
  for (const k of keys) out[k] = median(runs.map((r) => get(r, k)))
  out["server.cpuPctOfOneCore"] = median(runs.map((r) => (r.server.cpuMs / (r.measure.actualSec * 1000)) * 100))
  out.errors = runs.reduce((a, r) => a + r.errors.count, 0)
  out.handshakesTotal = runs.reduce((a, r) => a + r.handshake.count, 0)
  out.loadavg = runs[runs.length - 1].conditions.loadavg
  out.perRep = runs.map((r) => ({ label: r.label, p50: r.handshake.p50, p90: r.handshake.p90, p99: r.handshake.p99, p999: r.handshake.p999, n: r.handshake.count, reqPerHs: r.server.requestsPerHandshake, stmtPerHs: r.server.statementsPerHandshake, cpuMsPerHs: r.server.cpuMsPerHandshake, err: r.errors.count }))
  return out
}
const base = summarize(reps("baseline"))
const after = summarize(reps("after"))
const tuned = one("tuned100")
const fallback = one("fallback-oldserver")
const compat = one("compat-oldclient")
const modelBase = one("model2ms-baseline")
const modelAfter = one("model2ms-after")
const d = (a, b) => (a === 0 ? null : +(((b - a) / a) * 100).toFixed(1))
const delta = {
  p50: d(base["handshake.p50"], after["handshake.p50"]), p90: d(base["handshake.p90"], after["handshake.p90"]),
  p99: d(base["handshake.p99"], after["handshake.p99"]), p999: d(base["handshake.p999"], after["handshake.p999"]),
  reqPerHs: d(base["server.requestsPerHandshake"], after["server.requestsPerHandshake"]),
  stmtPerHs: d(base["server.statementsPerHandshake"], after["server.statementsPerHandshake"]),
  cpuMsPerHs: d(base["server.cpuMsPerHandshake"], after["server.cpuMsPerHandshake"]),
  cpuPct: d(base["server.cpuPctOfOneCore"], after["server.cpuPctOfOneCore"]),
  peakRss: d(base["server.peakRssMb"], after["server.peakRssMb"]),
  perSec: d(base["handshake.perSec"], after["handshake.perSec"]),
}
const out = { generatedAt: new Date().toISOString(), node: process.version, conditions: { concurrency: 32, warmupSec: 2, measureSec: 8, reps: 3, joinDelayMs: [100, 400], tailMs: 1000, modelLatencyMs: 2 }, baseline: base, after, delta, tuned100ms: tuned, fallbackOldServer: fallback, compatOldClient: compat, model2ms: { baseline: modelBase, after: modelAfter } }
writeFileSync(O + "baseline.json", JSON.stringify({ ...base, rawReps: base.perRep }, null, 2))
writeFileSync(O + "after.json", JSON.stringify({ ...after, rawReps: after.perRep }, null, 2))
writeFileSync(O + "summary.json", JSON.stringify(out, null, 2))
const row = (name, a, b, unit = "", deltaPct) => "| " + name + " | " + a + unit + " | " + b + unit + " | " + (deltaPct == null ? "—" : (deltaPct > 0 ? "+" : "") + deltaPct + "%") + " |"
const single = (j) => ({ p50: j.handshake.p50, p90: j.handshake.p90, p99: j.handshake.p99, n: j.handshake.count, reqPerHs: j.server.requestsPerHandshake, stmtPerHs: j.server.statementsPerHandshake, cpuMsPerHs: j.server.cpuMsPerHandshake, err: j.errors.count })
const summaryRow = (name, s) => L.push("| " + name + " | " + s["handshake.p50"] + " | " + s["handshake.p90"] + " | " + s["handshake.p99"] + " | " + s.handshakesTotal + " | " + s["server.requestsPerHandshake"] + " | " + s["server.statementsPerHandshake"] + " | " + s["server.cpuMsPerHandshake"] + " | " + s.errors + " |")
const L = []
L.push("# ① Sites Worker + D1 HTTP 信令：长轮询/快速协商端到端握手延迟（baseline vs after）")
L.push("")
L.push("- 生成时间: " + out.generatedAt + "；node " + out.node)
L.push("- 口径: N=32 并发握手会话；server 在独立子进程（node:http + node:sqlite D1 适配器；语句/往返/CPU/持有连接由 server 自报），loadgen 在另一进程并使用**真实客户端 bundle**（baseline = git show HEAD:src/client/signaling.ts，after = 当前 src/client/signaling.ts），经 AsyncLocalStorage fetch shim 驱动。warmup 2s + measure 8s × 3 reps 取中位数；create 后 100–400ms 才 join（模拟自动化/快速 join）；answer 后保持 1000ms 尾部轮询模拟 DataChannel 建立前协商，再关闭两端。")
L.push("- 时间线定义: receiver POST /join 发出 → sender 收到 paired → sender POST offer → receiver 收到 offer → receiver POST answer → sender 收到 answer。")
L.push("- 共享 12 核机器，loadavg " + JSON.stringify(base.loadavg) + "（同期其他 agent 压测）；前后同 harness、同机器、相邻时段。")
L.push("")
L.push("## 1. 端到端握手时间线（3 reps 中位数）")
L.push("")
L.push("| 指标 | baseline (700ms 轮询) | after (长轮询) | Δ |")
L.push("|---|---:|---:|---:|")
L.push(row("握手 P50", base["handshake.p50"], after["handshake.p50"], " ms", delta.p50))
L.push(row("握手 P90", base["handshake.p90"], after["handshake.p90"], " ms", delta.p90))
L.push(row("握手 P99", base["handshake.p99"], after["handshake.p99"], " ms", delta.p99))
L.push(row("握手 P999", base["handshake.p999"], after["handshake.p999"], " ms", delta.p999))
L.push(row("握手/秒（闭环节奏）", base["handshake.perSec"], after["handshake.perSec"], "", delta.perSec))
L.push(row("样本数（3 reps 合计）", base.handshakesTotal, after.handshakesTotal))
L.push(row("错误数", base.errors, after.errors))
L.push("")
L.push("## 2. 代价（同一测量窗口，按完成的握手归一化）")
L.push("")
L.push("| 指标 | baseline | after | Δ |")
L.push("|---|---:|---:|---:|")
L.push(row("server HTTP 请求/握手", base["server.requestsPerHandshake"], after["server.requestsPerHandshake"], "", delta.reqPerHs))
L.push(row("DB 语句/握手", base["server.statementsPerHandshake"], after["server.statementsPerHandshake"], "", delta.stmtPerHs))
L.push(row("长轮询请求/握手", base["server.waitsPerHandshake"], after["server.waitsPerHandshake"]))
L.push(row("轮询 GET/握手", base["server.pollsPerHandshake"], after["server.pollsPerHandshake"]))
L.push(row("同时持有请求峰值", base["server.heldPeak"], after["server.heldPeak"], " 个"))
L.push(row("同时持有请求均值", base["server.heldAvg"], after["server.heldAvg"], " 个"))
L.push(row("server CPU ms/握手", base["server.cpuMsPerHandshake"], after["server.cpuMsPerHandshake"], "", delta.cpuMsPerHs))
L.push(row("server CPU 占单核", base["server.cpuPctOfOneCore"], after["server.cpuPctOfOneCore"], " %", delta.cpuPct))
L.push(row("峰值 RSS", base["server.peakRssMb"], after["server.peakRssMb"], " MB", delta.peakRss))
L.push(row("被客户端中止的持有请求/握手", base["server.abortedRequests"], after["server.abortedRequests"]))
L.push(row("GC 事件/秒", base["gc.perSec"], after["gc.perSec"]))
L.push("")
L.push("> 诚实说明：after 的 DB 语句/握手 +" + delta.stmtPerHs + "%。原因是长轮询在持有请求期间按 25/100/250ms 阶梯重复执行同一条 inbox 语句；基线把同样的等待摊成每 700ms 一次 HTTP 请求（每次 1 条语句）。本测量把 answer 后的 1s 尾部协商也计入（两方案同口径），这是语句数的主要来源；真实部署 DataChannel 打开后立即 stopPolling，尾部成本与协商时长成正比。")
L.push("")
L.push("## 3. 调参对照（同一 harness；1 rep × 8s）")
L.push("")
L.push("| 配置 | 握手 P50 | P90 | P99 | 样本 | 请求/握手 | 语句/握手 | CPU ms/握手 | 错误 |")
L.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
const srow = (name, s) => L.push("| " + name + " | " + s.p50 + " | " + s.p90 + " | " + s.p99 + " | " + s.n + " | " + s.reqPerHs + " | " + s.stmtPerHs + " | " + s.cpuMsPerHs + " | " + s.err + " |")
summaryRow("baseline（700ms 轮询）", base)
summaryRow("after 默认（25/100/250ms 阶梯）", after)
srow("after-tuned100（100ms 常数，3s 后 250ms）", single(tuned))
srow("after 客户端 + 旧 server（回退 700ms）", single(fallback))
srow("旧 client + after server（无 wait，同 v1）", single(compat))
L.push("")
L.push("> tuned100 为 bench-only 变体（对 .build/http-after.mjs 常量做 sed：25ms→100ms、快档窗口 750ms→3000ms，不改 src）；默认配置的语句成本主要来自 25ms 快档，若 D1 成本敏感推荐 100ms 常数：语句/握手约 39（2.3× baseline）、P99 约 209ms（仍 6.2× 优于 baseline），延迟-成本可调。")
L.push("")
L.push("## 4. 模型 D1（每条语句 +2ms 网络往返；1 rep × 8s）")
L.push("")
L.push("| 配置 | 握手 P50 | P90 | P99 | 样本 | 语句/握手 | 错误 |")
L.push("|---|---:|---:|---:|---:|---:|---:|")
const mrow = (name, j) => L.push("| " + name + " | " + j.handshake.p50 + " | " + j.handshake.p90 + " | " + j.handshake.p99 + " | " + j.handshake.count + " | " + j.server.statementsPerHandshake + " | " + j.errors.count + " |")
mrow("baseline +2ms/语句", modelBase)
mrow("after +2ms/语句", modelAfter)
L.push("")
L.push("## 5. 正确性 / 回归证据")
L.push("")
L.push("- 35 步 HTTP 差分（v1 HEAD vs after，不带 wait 的路径）：35/35，0 diff，metaDiffs=[]，PASS（bench/verify/http-diff.mjs；结果 results/http-diff.json）。")
L.push("- 独立验证者 verifier2 的长轮询语义差分（no-wait 立即返回、invalid wait 忽略且 JSON 形状不变、wait 超时 ~wait 返回同 body、消息/配对/关闭提前唤醒、未读消息不持有、abort 可结算、50 个持有请求不阻塞 create）：全部 pass（bench/verify2/longpoll-diff.mjs；结果 results/longpoll-diff.json）。")
L.push("- 旧 server + 新 client：首个空响应远快于请求的 wait，客户端判定 server 不支持 wait 并回退 700ms 轮询，握手正确完成且 0 错误（见 §3）。")
L.push("- 新 server + 旧 client：不带 wait 时服务端走与 v1 完全相同的单查询路径（35 步差分 0 diff），旧客户端行为不变。")
L.push("- npx tsc --noEmit PASS；npx vitest run tests/unit 24/24 PASS。")
L.push("")
L.push("## 6. 结论与建议")
L.push("")
L.push("- 端到端握手 P50/P99 从 " + base["handshake.p50"] + " / " + base["handshake.p99"] + " ms 降到 " + after["handshake.p50"] + " / " + after["handshake.p99"] + " ms（" + (base["handshake.p50"] / after["handshake.p50"]).toFixed(1) + "× / " + (base["handshake.p99"] / after["handshake.p99"]).toFixed(1) + "×），达到一个量级以上；剩余延迟 = 3 个状态跳变（paired/offer/answer）的检测间隔（25ms 档）+ HTTP/DB 往返。")
L.push("- 代价：DB 语句/握手 " + base["server.statementsPerHandshake"] + " → " + after["server.statementsPerHandshake"] + "（+" + delta.stmtPerHs + "%）；同时持有请求峰值 " + after["server.heldPeak"] + "（≈2×N，两侧各 1 个长轮询）；HTTP 请求/握手 " + base["server.requestsPerHandshake"] + " → " + after["server.requestsPerHandshake"] + "（基本持平），CPU/握手 " + base["server.cpuMsPerHandshake"] + " → " + after["server.cpuMsPerHandshake"] + " ms（吞吐 " + base["handshake.perSec"] + " → " + after["handshake.perSec"] + " 握手/s，CPU 占单核 " + base["server.cpuPctOfOneCore"] + "% → " + after["server.cpuPctOfOneCore"] + "%）。")
L.push("- 推荐：默认 25ms 快档只覆盖每次持有的前 750ms（覆盖快速 join 窗口），随后 100ms→250ms 降档；D1 成本敏感时用 tuned100（100ms 常数）：语句/握手约减半，P99 仍约 " + tuned.handshake.p99 + " ms。空房间长时间等 join 是最坏成本场景（750ms 后降档、上限由 wait 与客户端 10s wait 约束）。")
L.push("- 残余风险：Workers 运行时对客户端断开后持有请求的感知不确定（若不能像本 node 适配器那样 abort，服务器会在剩余 wait 内继续查询；本测量每握手 " + after["server.abortedRequests"] + " 个持有请求被中止后 server 立即停止）。模型 +2ms/语句下 after 绝对延迟增加但相对优势保持；需在 staging 用真实 D1/Workers 复测。")
L.push("")
const md = L.join("\n") + "\n"
writeFileSync(O + "summary.md", md)
console.log(md)
console.log("WROTE " + O + "summary.md baseline.json after.json summary.json")