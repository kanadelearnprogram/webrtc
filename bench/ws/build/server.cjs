"use strict";

// bench/ws/server.ts
var import_node_http = require("node:http");

// src/server/signaling.ts
var import_node_crypto = require("node:crypto");
var import_node_net = require("node:net");
var import_ws = require("ws");

// src/shared/protocol.ts
var BLOCK_BYTES = 64 * 1024;
var TAG_BYTES = 16;
var MAX_BLOCKS = 2 ** 32;
var WINDOW_BLOCKS = 8;
var LOW_WATERMARK = 256 * 1024;
var HIGH_WATERMARK = WINDOW_BLOCKS * (BLOCK_BYTES + TAG_BYTES);
var ROOM_CODE = /^[A-Z0-9]{6}$/;
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readSignalRequest(value) {
  if (!isRecord(value)) return;
  switch (value.type) {
    case "create":
      return { type: "create" };
    case "join":
      if (typeof value.code === "string" && ROOM_CODE.test(value.code)) return { type: "join", code: value.code };
      break;
    case "offer":
    case "answer":
      if (typeof value.sdp === "string" && value.sdp.length > 0 && value.sdp.length <= 64 * 1024) {
        return { type: value.type, sdp: value.sdp };
      }
      break;
    case "ice-candidate": {
      if (!isRecord(value.candidate)) break;
      const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value.candidate;
      if (typeof candidate === "string" && candidate.length <= 4096 && (sdpMid == null || typeof sdpMid === "string" && sdpMid.length <= 256) && (sdpMLineIndex == null || typeof sdpMLineIndex === "number" && Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex <= 65535) && (usernameFragment == null || typeof usernameFragment === "string" && usernameFragment.length <= 256)) {
        return { type: "ice-candidate", candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } };
      }
      break;
    }
  }
}

// src/server/signaling.ts
var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
function identifyPeer(socket, request) {
  const ip = request.socket.remoteAddress;
  const loopback = ip === "::1" || ip === "127.0.0.1" || ip === "::ffff:127.0.0.1";
  const header = request.headers["x-webrtc-lan-endpoint"];
  if (loopback && typeof header === "string") {
    const [host, address2, extra] = header.split(" ");
    if (!extra && (0, import_node_net.isIPv4)(host) && (0, import_node_net.isIPv4)(address2)) return { socket, local: false, lan: { host, address: address2 } };
  }
  return { socket, local: loopback && header === void 0 };
}
function directLanAddress(source, target) {
  if (source.lan && (target.local || source.lan.host === target.lan?.host)) return source.lan.address;
  if (source.local) return target.lan?.host;
}
function directLanCandidate(candidate, address2) {
  const fields = candidate.candidate?.split(" ");
  if (!fields || !fields[0]?.startsWith("candidate:") || fields[1] !== "1" || fields[2]?.toLowerCase() !== "udp" || !fields[4]?.toLowerCase().endsWith(".local") || fields[6] !== "typ" || fields[7] !== "host") return;
  fields[4] = address2;
  return { ...candidate, candidate: fields.join(" ") };
}
function send(socket, message) {
  if (socket?.readyState === import_ws.WebSocket.OPEN) socket.send(JSON.stringify(message));
}
function attachSignaling(server) {
  const rooms = /* @__PURE__ */ new Map();
  const peersAlive = /* @__PURE__ */ new WeakSet();
  const wss = new import_ws.WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/signal") return;
    wss.handleUpgrade(request, socket, head, (client) => wss.emit("connection", client, request));
  });
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!peersAlive.delete(socket)) socket.terminate();
      else if (socket.readyState === import_ws.WebSocket.OPEN) socket.ping();
    }
  }, 3e4);
  heartbeat.unref();
  server.once("close", () => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  });
  wss.once("close", () => clearInterval(heartbeat));
  wss.on("connection", (socket, upgradeRequest) => {
    const peer = identifyPeer(socket, upgradeRequest);
    let room;
    const invalid = () => send(socket, { type: "error", code: "invalid-message" });
    peersAlive.add(socket);
    socket.on("error", () => socket.terminate());
    socket.on("pong", () => peersAlive.add(socket));
    socket.on("message", (data, isBinary) => {
      if (isBinary) return invalid();
      let request;
      try {
        request = readSignalRequest(JSON.parse(data.toString()));
      } catch {
        return invalid();
      }
      if (!request) return invalid();
      if (request.type === "create") {
        if (room) return invalid();
        let code;
        do {
          code = Array.from({ length: 6 }, () => ALPHABET[(0, import_node_crypto.randomInt)(ALPHABET.length)]).join("");
        } while (rooms.has(code));
        room = { code, sender: peer };
        rooms.set(code, room);
        return send(socket, { type: "created", code });
      }
      if (request.type === "join") {
        if (room) return invalid();
        const target2 = rooms.get(request.code);
        if (!target2) return send(socket, { type: "error", code: "room-not-found" });
        if (target2.receiver) return send(socket, { type: "error", code: "room-full" });
        room = target2;
        room.receiver = peer;
        send(socket, { type: "paired" });
        return send(room.sender.socket, { type: "paired" });
      }
      if (!room?.receiver || rooms.get(room.code) !== room) return invalid();
      const isSender = room.sender === peer;
      if (request.type === "offer" && !isSender || request.type === "answer" && isSender) return invalid();
      const target = isSender ? room.receiver : room.sender;
      send(target.socket, request);
      if (request.type === "ice-candidate") {
        const address2 = directLanAddress(peer, target);
        const candidate = address2 && directLanCandidate(request.candidate, address2);
        if (candidate) send(target.socket, { type: "ice-candidate", candidate });
      }
    });
    socket.on("close", () => {
      if (!room || rooms.get(room.code) !== room) return;
      rooms.delete(room.code);
      send((room.sender === peer ? room.receiver : room.sender)?.socket, { type: "peer-disconnected" });
    });
  });
  return wss;
}

// bench/ws/server.ts
var http = (0, import_node_http.createServer)();
attachSignaling(http);
var peakRss = 0;
setInterval(() => {
  const rss = process.memoryUsage.rss();
  if (rss > peakRss) peakRss = rss;
}, 250).unref();
var samples = [];
setInterval(() => {
  const c = process.cpuUsage();
  samples.push({ t: performance.now(), cpu: { user: c.user, system: c.system } });
}, 100).unref();
function reply(message) {
  try {
    process.send?.(message);
  } catch {
  }
}
process.on("message", (message) => {
  if (message?.type === "mark") {
    const cpu = process.cpuUsage();
    samples.push({ t: performance.now(), cpu: { user: cpu.user, system: cpu.system } });
    reply({ type: "mark", name: message.name, index: samples.length - 1, wall: performance.now(), pid: process.pid });
    return;
  }
  if (message?.type === "stats") {
    const cpu = process.cpuUsage();
    const memory = process.memoryUsage();
    reply({
      type: "stats",
      samples,
      cpu: { user: cpu.user, system: cpu.system },
      wall: performance.now(),
      peakRss,
      rss: memory.rss,
      pid: process.pid,
      resourceUsage: process.resourceUsage()
    });
  }
});
var address = () => {
  const a = http.address();
  if (a && typeof a === "object") console.log("PORT " + a.port);
};
if (process.env.BENCH_PORT) http.listen(Number(process.env.BENCH_PORT), "127.0.0.1", address);
else http.listen(0, "127.0.0.1", address);
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
