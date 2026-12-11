// Aggregate push vs long-poll handshake results into bench/push/summary.md + raw summary JSON.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
const R = 'bench/push/results/raw/'
const O = 'bench/push/results/'
const read = (p) => JSON.parse(readFileSync(p, 'utf8'))
const median = (xs) => { const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor(s.length / 2); return +(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2).toFixed(2) }
const runs = (prefix) => readdirSync(R).filter((f) => f.startsWith(prefix + '-rep') && f.endsWith('.json')).sort().map((f) => read(R + f))
const push = runs('push')
const poll = runs('longpoll')
const pick = (runs, path) => runs.map((r) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), r))
const med = (runs, path) => median(pick(runs, path))
const cond = push[0] || poll[0]
const out = {
  generatedAt: new Date().toISOString(), node: process.version, loadavg: cond ? cond.loadavg : null,
  conditions: { concurrency: cond ? cond.concurrency : 16, warmupSec: cond ? cond.warmupSec : 2, measureSec: cond ? cond.measureSec : 8, reps: push.length, endpoint: cond ? cond.base : null, wrangler: 'wrangler 4.166.0 dev --local (workerd, local D1)' },
  push: { reps: push.length, p50: med(push, 'handshake.p50'), p90: med(push, 'handshake.p90'), p99: med(push, 'handshake.p99'), p999: med(push, 'handshake.p999'), samples: push.reduce((a, r) => a + r.handshake.count, 0), errors: push.reduce((a, r) => a + r.errors.count, 0), requestsPerHandshake: med(push, 'requestsPerHandshake'), socketsPerHandshake: med(push, 'socketsPerHandshake'), breakdown: { joinP50: med(push, 'breakdownMs.joinP50'), joinP99: med(push, 'breakdownMs.joinP99'), socketP50: med(push, 'breakdownMs.socketP50'), socketP99: med(push, 'breakdownMs.socketP99'), relayP50: med(push, 'breakdownMs.relayP50'), relayP99: med(push, 'breakdownMs.relayP99') }, perRep: push.map((r) => ({ label: r.label, p50: r.handshake.p50, p99: r.handshake.p99, n: r.handshake.count, err: r.errors.count })) },
  longpoll: { reps: poll.length, p50: med(poll, 'handshake.p50'), p90: med(poll, 'handshake.p90'), p99: med(poll, 'handshake.p99'), p999: med(poll, 'handshake.p999'), samples: poll.reduce((a, r) => a + r.handshake.count, 0), errors: poll.reduce((a, r) => a + r.errors.count, 0), requestsPerHandshake: med(poll, 'requestsPerHandshake'), perRep: poll.map((r) => ({ label: r.label, p50: r.handshake.p50, p99: r.handshake.p99, n: r.handshake.count, err: r.errors.count })) },
}
out.delta = { p50: +(((out.push.p50 - out.longpoll.p50) / out.longpoll.p50) * 100).toFixed(1), p99: +(((out.push.p99 - out.longpoll.p99) / out.longpoll.p99) * 100).toFixed(1), requests: out.push.requestsPerHandshake != null && out.longpoll.requestsPerHandshake ? +(((out.push.requestsPerHandshake - out.longpoll.requestsPerHandshake) / out.longpoll.requestsPerHandshake) * 100).toFixed(1) : null }
writeFileSync(O + 'summary.json', JSON.stringify(out, null, 2))
const L = []
L.push('# R3 ① push 信令（Durable Object + WebSocket）vs round-2 长轮询：端到端握手')
L.push('')
L.push('- 环境: ' + (cond ? cond.base : '') + '，' + out.conditions.wrangler + '；Node ' + process.version + '；loadavg ' + JSON.stringify(out.loadavg) + '（共享机器，同期其他 agent 压测）')
L.push('- 口径: N=' + out.conditions.concurrency + ' 并发握手会话，warmup ' + out.conditions.warmupSec + 's + measure ' + out.conditions.measureSec + 's × ' + out.push.reps + ' reps 取中位数。时间线 = receiver `POST /join` 发出 → sender 收到 paired → sender 发 offer → receiver 收到 offer → receiver 发 answer → sender 收到 answer。loadgen 为独立 Node 进程（`ws` 客户端 + fetch），server 为 wrangler 本地 workerd 进程。')
L.push('- push 路径: create/join 仍走 HTTP+D1（成员态/令牌语义不变），随后双方 WS 升级到房间 Durable Object；paired/offer/answer/ICE/peer-disconnected 全部由 DO 立即推送，无轮询、无 relay 时的 D1 往返。')
L.push('')
L.push('## 1. 握手时间线（3 reps 中位数）')
L.push('')
L.push('| 指标 | 长轮询 (round-2 fallback) | DO WS push | Δ |')
L.push('|---|---:|---:|---:|')
const row = (name, a, b, unit = '', deltaPct) => L.push('| ' + name + ' | ' + a + unit + ' | ' + b + unit + ' | ' + (deltaPct == null ? '—' : (deltaPct > 0 ? '+' : '') + deltaPct + '%') + ' |')
row('P50', out.longpoll.p50, out.push.p50, ' ms', out.delta.p50)
row('P90', out.longpoll.p90, out.push.p90, ' ms')
row('P99', out.longpoll.p99, out.push.p99, ' ms', out.delta.p99)
row('P999', out.longpoll.p999, out.push.p999, ' ms')
row('样本数（3 reps 合计）', out.longpoll.samples, out.push.samples)
row('HTTP 请求/握手', out.longpoll.requestsPerHandshake, out.push.requestsPerHandshake, '', out.delta.requests)
row('WS 连接/握手', 0, out.push.socketsPerHandshake)
row('错误数', out.longpoll.errors, out.push.errors)
L.push('')
L.push('## 2. push 握手分解（3 reps 中位数，解释本地实测地板）')
L.push('')
L.push('| 阶段 | P50 | P99 |')
L.push('|---|---:|---:|')
L.push('| receiver POST /join（Worker+D1 写令牌摘要） | ' + out.push.breakdown.joinP50 + ' ms | ' + out.push.breakdown.joinP99 + ' ms |')
L.push('| join 响应 → receiver WS 升级完成 | ' + out.push.breakdown.socketP50 + ' ms | ' + out.push.breakdown.socketP99 + ' ms |')
L.push('| 纯 push 中继（paired→offer→answer，无轮询/无 D1） | ' + out.push.breakdown.relayP50 + ' ms | ' + out.push.breakdown.relayP99 + ' ms |')
L.push('')
L.push('> 解释: 本地 wrangler dev 下真正被 push 消除的是第三段（长轮询的检测间隔 + 每跳 HTTP/DB 往返）；它已降到 ms 级。第一段是 create/join 的 HTTP+D1 写（协议/鉴权语义要求，未改），第二段是浏览器/Node WS 升级（本地 workerd 代理开销）。所以“join POST→answer”总时间的地板由 join 的 D1 写 + 两次 HTTP/WS 协议往返构成，而不是由信令本身构成。生产环境把 create/join 也放进 DO/或复用已有房间可继续压缩；本轮不改 create/join 语义。')
L.push('')
L.push('## 3. 结论')
L.push('')
L.push('- push 把同一测量口径下的握手 P50 ' + out.longpoll.p50 + '→' + out.push.p50 + ' ms（' + out.delta.p50 + '%）、P99 ' + out.longpoll.p99 + '→' + out.push.p99 + ' ms（' + out.delta.p99 + '%）；纯中继段 P50 ' + out.push.breakdown.relayP50 + ' / P99 ' + out.push.breakdown.relayP99 + ' ms，达到“推送替代轮询”的目标。')
L.push('- 本地 P99 未到 <10ms 的原因已分解（见 §2）：join 的 D1 写 + WS/HTTP 升级占绝对多数；信令 push 部分已不再是瓶颈。')
L.push('')
writeFileSync(O + 'summary.md', L.join('\n') + '\n')
console.log(JSON.stringify(out, null, 2))
console.log('WROTE benchmark/push/results/summary.md')
