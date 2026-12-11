// bench/ws/loadgen.ts
import { fork } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { WebSocket } from "ws";
var here = dirname(fileURLToPath(import.meta.url));
var ROOT = join(here, "..", "..", "..");
function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
var PAIRS = Number(arg("pairs", "64"));
var WARMUP_MS = Number(arg("warmup-ms", "2000"));
var MEASURE_MS = Number(arg("measure-ms", "8000"));
var LIGHT_MS = Number(arg("light-ms", "2000"));
var LIGHT_PAIRS = Number(arg("light-pairs", "8"));
var LABEL = arg("label", "run");
var REP = arg("rep", "0");
var OUT = arg("out", "");
var SEND_WINDOW = Number(arg("window", "8"));
var FILLER = "a".repeat(900);
var EMPTY_PCT = { count: 0, p50: 0, p90: 0, p99: 0, p999: 0, mean: 0, max: 0 };
function percentiles(values, count) {
  if (count === 0) return { ...EMPTY_PCT };
  const arr = Float64Array.from(values.subarray(0, count)).sort();
  const at = (q) => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))];
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  return { count, p50: at(0.5), p90: at(0.9), p99: at(0.99), p999: at(0.999), mean: sum / arr.length, max: arr[arr.length - 1] };
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var serverPath = join(here, "server.mjs");
var extraArgs = process.env.SERVER_NODE_ARGS ? process.env.SERVER_NODE_ARGS.split(" ").filter(Boolean) : [];
var child = fork(serverPath, [], { cwd: ROOT, execArgv: ["--trace-gc", ...extraArgs], stdio: ["ignore", "pipe", "pipe", "ipc"] });
var stdout = "";
var stderr = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
});
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("server did not start: " + stderr)), 15e3);
  const onData = () => {
    if (!/^PORT [0-9]+/m.test(stdout)) return;
    clearTimeout(timer);
    child.stdout.off("data", onData);
    resolve();
  };
  child.stdout.on("data", onData);
});
var port = Number(/^PORT ([0-9]+)/m.exec(stdout)[1]);
var url = "ws://127.0.0.1:" + port + "/signal";
function mark(name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mark timeout " + name)), 1e4);
    const handler = (message) => {
      if (message?.type === "mark" && message.name === name) {
        clearTimeout(timer);
        child.off("message", handler);
        resolve({ cpuMs: (message.cpu.user + message.cpu.system) / 1e3, wall: message.wall });
      }
    };
    child.on("message", handler);
    child.send({ type: "mark", name });
  });
}
function stats() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("stats timeout")), 1e4);
    const handler = (message) => {
      if (message?.type === "stats") {
        clearTimeout(timer);
        child.off("message", handler);
        resolve(message);
      }
    };
    child.on("message", handler);
    child.send({ type: "stats" });
  });
}
var rtts = new Float64Array(4e6);
var rttCount = 0;
var recvTotal = 0;
var sentTotal = 0;
var errorTotal = 0;
function prefixOf(type) {
  return '{"type":"' + type + '","sdp":"';
}
function sendMessage(lane, ts) {
  lane.socket.send('{"type":"' + lane.type + '","sdp":"' + Math.round(ts * 1e3) + ";" + FILLER + '"}');
  sentTotal++;
}
function readTs(buffer, start) {
  let end = buffer.indexOf(59, start);
  if (end < 0) end = buffer.length;
  let value = 0;
  for (let i = start; i < end; i++) value = value * 10 + (buffer[i] - 48);
  return value;
}
function onMessage(lane, data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const ts = readTs(buffer, lane.inPrefix.length);
  const latency = performance.now() - ts / 1e3;
  if (rttCount < rtts.length) rtts[rttCount++] = latency;
  lane.recv++;
  recvTotal++;
  lane.inflight--;
  if (lane.running) {
    sendMessage(lane, performance.now());
    lane.inflight++;
  }
}
function startLanes(lanes, window) {
  for (const lane of lanes) {
    lane.running = true;
    lane.inflight = 0;
    for (let i = 0; i < window; i++) {
      sendMessage(lane, performance.now());
      lane.inflight++;
    }
  }
}
function stopLanes(lanes) {
  for (const lane of lanes) lane.running = false;
}
async function drain(lanes, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (lanes.every((lane) => lane.inflight <= 0)) return;
    await sleep(10);
  }
}
function openSocket() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}
function nextMessage(socket, timeoutMs = 1e4) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("message timeout")), timeoutMs);
    socket.once("message", (data) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(data.toString()));
      } catch (error) {
        reject(error);
      }
    });
  });
}
var pairs = [];
var coreLatencies = new Float64Array(PAIRS);
for (let i = 0; i < PAIRS; i++) {
  const [offerSocket, answerSocket] = await Promise.all([openSocket(), openSocket()]);
  const offerLane = { socket: offerSocket, type: "offer", inflight: 0, running: false, recv: 0, prefix: prefixOf("offer"), inPrefix: prefixOf("answer") };
  const answerLane = { socket: answerSocket, type: "answer", inflight: 0, running: false, recv: 0, prefix: prefixOf("answer"), inPrefix: prefixOf("offer") };
  offerSocket.on("message", (data) => onMessage(offerLane, data));
  answerSocket.on("message", (data) => onMessage(answerLane, data));
  offerSocket.on("error", () => {
    errorTotal++;
  });
  answerSocket.on("error", () => {
    errorTotal++;
  });
  const t0 = performance.now();
  offerSocket.send('{"type":"create"}');
  const created = await nextMessage(offerSocket);
  if (created.type !== "created") throw new Error("create failed: " + JSON.stringify(created));
  answerSocket.send(JSON.stringify({ type: "join", code: created.code }));
  const paired = await Promise.all([nextMessage(answerSocket), nextMessage(offerSocket)]);
  if (paired[0].type !== "paired" || paired[1].type !== "paired") throw new Error("pair failed");
  coreLatencies[i] = performance.now() - t0;
  pairs.push({ offer: offerLane, answer: answerLane });
}
var core = percentiles(coreLatencies, PAIRS);
var allLanes = pairs.flatMap((pair) => [pair.offer, pair.answer]);
startLanes(allLanes, SEND_WINDOW);
await sleep(WARMUP_MS);
rttCount = 0;
recvTotal = 0;
for (const lane of allLanes) lane.recv = 0;
var startCpu = await mark("start");
var tStart = performance.now();
await sleep(MEASURE_MS);
stopLanes(allLanes);
var recvAtStop = recvTotal;
var tStop = performance.now();
await drain(allLanes, 500);
var tDrain = performance.now();
var satMsgs = recvAtStop;
var satRtt = percentiles(rtts, rttCount);
var stopCpu = await mark("stop");
var satMs = tStop - tStart;
console.error("DEBUG sent=" + sentTotal + " recvAtStop=" + recvAtStop + " recvTotal=" + recvTotal + " inflight=" + allLanes.reduce((s, l) => s + l.inflight, 0));
console.error("DEBUG tStart=" + tStart.toFixed(1) + " tStop=" + tStop.toFixed(1) + " tDrain=" + tDrain.toFixed(1) + " msgs=" + satMsgs + " rttCount=" + rttCount);
var throughput = satMsgs / (satMs / 1e3);
var serverCpuMs = stopCpu.cpuMs - startCpu.cpuMs;
var cpuPerMsg = satMsgs > 0 ? serverCpuMs / satMsgs : 0;
var lightPairs = pairs.slice(0, Math.min(LIGHT_PAIRS, pairs.length));
var lightLanes = lightPairs.flatMap((pair) => [pair.offer, pair.answer]);
for (const lane of lightLanes) {
  lane.recv = 0;
  lane.inflight = 0;
}
rttCount = 0;
recvTotal = 0;
startLanes(lightLanes, 1);
await sleep(LIGHT_MS);
stopLanes(lightLanes);
await drain(lightLanes, 3e3);
var lightRtt = percentiles(rtts, rttCount);
var lightCount = recvTotal;
var serverStats = await stats();
if (process.env.WS_BENCH_STATS) console.error((/WS_BENCH_STATS .*/.exec(stderr) || ["(no stats)"])[0]);
var gcMatches = [...stdout.matchAll(/(Scavenge|Mark-Compact|Mark-Sweep)[^\n]*?MB, ([0-9.]+) \//g)];
var gc = {
  events: gcMatches.length,
  scavenge: gcMatches.filter((m) => m[1] === "Scavenge").length,
  markCompact: gcMatches.filter((m) => m[1] !== "Scavenge").length,
  pauseMs: gcMatches.reduce((sum, m) => sum + Number(m[2]), 0)
};
child.kill("SIGTERM");
await new Promise((resolve) => child.once("exit", () => resolve()));
await sleep(200);
var benchLine = /WS_BENCH_STATS .*/.exec(stderr)?.[0];
var os = await import("node:os");
var result = {
  label: LABEL,
  rep: Number(REP),
  config: { pairs: PAIRS, sendWindow: SEND_WINDOW, warmupMs: WARMUP_MS, measureMs: MEASURE_MS, lightMs: LIGHT_MS, lightPairs: lightLanes.length / 2, payloadBytes: FILLER.length + 46 },
  core,
  saturation: { msgs: satMsgs, wallMs: satMs, throughput, rtt: satRtt, serverCpuMs, cpuPerMsg },
  light: { msgs: lightCount, wallMs: LIGHT_MS, rtt: lightRtt },
  memory: { peakRssBytes: serverStats.peakRss, rssBytes: serverStats.rss, maxRssKb: serverStats.resourceUsage?.maxRSS ?? 0, serverCpuMsTotal: serverStats.cpu },
  gc,
  benchStats: benchLine ? JSON.parse(benchLine.slice("WS_BENCH_STATS ".length)) : null,
  errors: errorTotal,
  process: { node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length }
};
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(result, null, 2));
}
console.log(JSON.stringify(result));
process.exit(0);
