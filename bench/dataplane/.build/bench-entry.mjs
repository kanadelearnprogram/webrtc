// node_modules/@noble/hashes/esm/utils.js
function isBytes(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array";
}
function abytes(b, ...lengths) {
  if (!isBytes(b))
    throw new Error("Uint8Array expected");
  if (lengths.length > 0 && !lengths.includes(b.length))
    throw new Error("Uint8Array expected of length " + lengths + ", got length=" + b.length);
}
function aexists(instance, checkFinished = true) {
  if (instance.destroyed)
    throw new Error("Hash instance has been destroyed");
  if (checkFinished && instance.finished)
    throw new Error("Hash#digest() has already been called");
}
function aoutput(out, instance) {
  abytes(out);
  const min = instance.outputLen;
  if (out.length < min) {
    throw new Error("digestInto() expects output buffer of length at least " + min);
  }
}
function clean(...arrays) {
  for (let i = 0; i < arrays.length; i++) {
    arrays[i].fill(0);
  }
}
function createView(arr) {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}
function rotr(word, shift) {
  return word << 32 - shift | word >>> shift;
}
function utf8ToBytes(str) {
  if (typeof str !== "string")
    throw new Error("string expected");
  return new Uint8Array(new TextEncoder().encode(str));
}
function toBytes(data) {
  if (typeof data === "string")
    data = utf8ToBytes(data);
  abytes(data);
  return data;
}
var Hash = class {
};
function createHasher(hashCons) {
  const hashC = (msg) => hashCons().update(toBytes(msg)).digest();
  const tmp = hashCons();
  hashC.outputLen = tmp.outputLen;
  hashC.blockLen = tmp.blockLen;
  hashC.create = () => hashCons();
  return hashC;
}

// node_modules/@noble/hashes/esm/_md.js
function setBigUint64(view, byteOffset, value, isLE) {
  if (typeof view.setBigUint64 === "function")
    return view.setBigUint64(byteOffset, value, isLE);
  const _32n = BigInt(32);
  const _u32_max = BigInt(4294967295);
  const wh = Number(value >> _32n & _u32_max);
  const wl = Number(value & _u32_max);
  const h = isLE ? 4 : 0;
  const l = isLE ? 0 : 4;
  view.setUint32(byteOffset + h, wh, isLE);
  view.setUint32(byteOffset + l, wl, isLE);
}
function Chi(a, b, c) {
  return a & b ^ ~a & c;
}
function Maj(a, b, c) {
  return a & b ^ a & c ^ b & c;
}
var HashMD = class extends Hash {
  constructor(blockLen, outputLen, padOffset, isLE) {
    super();
    this.finished = false;
    this.length = 0;
    this.pos = 0;
    this.destroyed = false;
    this.blockLen = blockLen;
    this.outputLen = outputLen;
    this.padOffset = padOffset;
    this.isLE = isLE;
    this.buffer = new Uint8Array(blockLen);
    this.view = createView(this.buffer);
  }
  update(data) {
    aexists(this);
    data = toBytes(data);
    abytes(data);
    const { view, buffer, blockLen } = this;
    const len = data.length;
    for (let pos = 0; pos < len; ) {
      const take = Math.min(blockLen - this.pos, len - pos);
      if (take === blockLen) {
        const dataView = createView(data);
        for (; blockLen <= len - pos; pos += blockLen)
          this.process(dataView, pos);
        continue;
      }
      buffer.set(data.subarray(pos, pos + take), this.pos);
      this.pos += take;
      pos += take;
      if (this.pos === blockLen) {
        this.process(view, 0);
        this.pos = 0;
      }
    }
    this.length += data.length;
    this.roundClean();
    return this;
  }
  digestInto(out) {
    aexists(this);
    aoutput(out, this);
    this.finished = true;
    const { buffer, view, blockLen, isLE } = this;
    let { pos } = this;
    buffer[pos++] = 128;
    clean(this.buffer.subarray(pos));
    if (this.padOffset > blockLen - pos) {
      this.process(view, 0);
      pos = 0;
    }
    for (let i = pos; i < blockLen; i++)
      buffer[i] = 0;
    setBigUint64(view, blockLen - 8, BigInt(this.length * 8), isLE);
    this.process(view, 0);
    const oview = createView(out);
    const len = this.outputLen;
    if (len % 4)
      throw new Error("_sha2: outputLen should be aligned to 32bit");
    const outLen = len / 4;
    const state = this.get();
    if (outLen > state.length)
      throw new Error("_sha2: outputLen bigger than state");
    for (let i = 0; i < outLen; i++)
      oview.setUint32(4 * i, state[i], isLE);
  }
  digest() {
    const { buffer, outputLen } = this;
    this.digestInto(buffer);
    const res = buffer.slice(0, outputLen);
    this.destroy();
    return res;
  }
  _cloneInto(to) {
    to || (to = new this.constructor());
    to.set(...this.get());
    const { blockLen, buffer, length, finished, destroyed, pos } = this;
    to.destroyed = destroyed;
    to.finished = finished;
    to.length = length;
    to.pos = pos;
    if (length % blockLen)
      to.buffer.set(buffer);
    return to;
  }
  clone() {
    return this._cloneInto();
  }
};
var SHA256_IV = /* @__PURE__ */ Uint32Array.from([
  1779033703,
  3144134277,
  1013904242,
  2773480762,
  1359893119,
  2600822924,
  528734635,
  1541459225
]);

// node_modules/@noble/hashes/esm/sha2.js
var SHA256_K = /* @__PURE__ */ Uint32Array.from([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);
var SHA256_W = /* @__PURE__ */ new Uint32Array(64);
var SHA256 = class extends HashMD {
  constructor(outputLen = 32) {
    super(64, outputLen, 8, false);
    this.A = SHA256_IV[0] | 0;
    this.B = SHA256_IV[1] | 0;
    this.C = SHA256_IV[2] | 0;
    this.D = SHA256_IV[3] | 0;
    this.E = SHA256_IV[4] | 0;
    this.F = SHA256_IV[5] | 0;
    this.G = SHA256_IV[6] | 0;
    this.H = SHA256_IV[7] | 0;
  }
  get() {
    const { A, B, C, D, E, F, G, H } = this;
    return [A, B, C, D, E, F, G, H];
  }
  // prettier-ignore
  set(A, B, C, D, E, F, G, H) {
    this.A = A | 0;
    this.B = B | 0;
    this.C = C | 0;
    this.D = D | 0;
    this.E = E | 0;
    this.F = F | 0;
    this.G = G | 0;
    this.H = H | 0;
  }
  process(view, offset) {
    for (let i = 0; i < 16; i++, offset += 4)
      SHA256_W[i] = view.getUint32(offset, false);
    for (let i = 16; i < 64; i++) {
      const W15 = SHA256_W[i - 15];
      const W2 = SHA256_W[i - 2];
      const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3;
      const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
      SHA256_W[i] = s1 + SHA256_W[i - 7] + s0 + SHA256_W[i - 16] | 0;
    }
    let { A, B, C, D, E, F, G, H } = this;
    for (let i = 0; i < 64; i++) {
      const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
      const T1 = H + sigma1 + Chi(E, F, G) + SHA256_K[i] + SHA256_W[i] | 0;
      const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
      const T2 = sigma0 + Maj(A, B, C) | 0;
      H = G;
      G = F;
      F = E;
      E = D + T1 | 0;
      D = C;
      C = B;
      B = A;
      A = T1 + T2 | 0;
    }
    A = A + this.A | 0;
    B = B + this.B | 0;
    C = C + this.C | 0;
    D = D + this.D | 0;
    E = E + this.E | 0;
    F = F + this.F | 0;
    G = G + this.G | 0;
    H = H + this.H | 0;
    this.set(A, B, C, D, E, F, G, H);
  }
  roundClean() {
    clean(SHA256_W);
  }
  destroy() {
    this.set(0, 0, 0, 0, 0, 0, 0, 0);
    clean(this.buffer);
  }
};
var sha256 = /* @__PURE__ */ createHasher(() => new SHA256());

// node_modules/@noble/hashes/esm/sha256.js
var sha2562 = sha256;

// src/shared/protocol.ts
var BLOCK_BYTES = 64 * 1024;
var TAG_BYTES = 16;
var MAX_BLOCKS = 2 ** 32;
var WINDOW_BLOCKS = 8;
var LOW_WATERMARK = 256 * 1024;
var HIGH_WATERMARK = WINDOW_BLOCKS * (BLOCK_BYTES + TAG_BYTES);

// src/client/crypto.ts
var NATIVE_HASH_LIMIT = 8 * 1024 * 1024;
var HASH_READ_BYTES = 1024 * 1024;
function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function deriveIv(nonce, index) {
  if (nonce.length !== 8 || !Number.isInteger(index) || index < 0 || index >= MAX_BLOCKS) {
    throw new RangeError("\u65E0\u6548\u7684 nonce \u6216\u5757\u7D22\u5F15");
  }
  const iv = new Uint8Array(12);
  iv.set(nonce);
  new DataView(iv.buffer).setUint32(8, index, false);
  return iv;
}
function importKey(raw, usage) {
  if (raw.length !== 32) throw new RangeError("AES \u5BC6\u94A5\u5FC5\u987B\u4E3A 256 \u4F4D");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [usage]);
}
function encryptChunk(key, nonce, index, data) {
  return crypto.subtle.encrypt({ name: "AES-GCM", iv: deriveIv(nonce, index), tagLength: TAG_BYTES * 8 }, key, data);
}
async function decryptChunk(key, nonce, index, data) {
  try {
    return await crypto.subtle.decrypt({ name: "AES-GCM", iv: deriveIv(nonce, index), tagLength: TAG_BYTES * 8 }, key, data);
  } catch {
    throw new Error("\u6587\u4EF6\u5757\u89E3\u5BC6\u5931\u8D25\uFF0C\u4F20\u8F93\u5DF2\u4E2D\u6B62");
  }
}
async function nativeDigest(data) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}
async function hashFile(file, signal2, onProgress) {
  signal2.throwIfAborted();
  if (file.size <= NATIVE_HASH_LIMIT) {
    const digest = await nativeDigest(await file.arrayBuffer());
    signal2.throwIfAborted();
    onProgress(file.size);
    return digest;
  }
  const hash = sha2562.create();
  try {
    for (let start = 0; start < file.size; start += HASH_READ_BYTES) {
      const end = Math.min(start + HASH_READ_BYTES, file.size);
      const data = await file.slice(start, end).arrayBuffer();
      signal2.throwIfAborted();
      hash.update(new Uint8Array(data));
      onProgress(end);
    }
    return toHex(hash.digest());
  } finally {
    hash.destroy();
  }
}
function createReceivedHash(size) {
  const small = size <= NATIVE_HASH_LIMIT ? new Uint8Array(size) : void 0;
  const incremental = small ? void 0 : sha2562.create();
  return {
    update(data, offset) {
      const bytes = new Uint8Array(data);
      if (small) small.set(bytes, offset);
      else incremental.update(bytes);
    },
    async verify(expected) {
      const actual = small ? await nativeDigest(small) : toHex(incremental.digest());
      if (actual !== expected) throw new Error("\u6587\u4EF6 SHA-256 \u6821\u9A8C\u5931\u8D25\uFF0C\u672A\u63D0\u4EA4\u6587\u4EF6");
      return actual;
    },
    dispose() {
      incremental?.destroy();
    }
  };
}

// src/client/flow.ts
function waitForEvent(target, name2, signal2) {
  signal2.throwIfAborted();
  return new Promise((resolve, reject) => {
    function cleanup() {
      target.removeEventListener(name2, ready);
      signal2.removeEventListener("abort", aborted);
    }
    function ready() {
      cleanup();
      resolve();
    }
    function aborted() {
      cleanup();
      reject(signal2.reason);
    }
    target.addEventListener(name2, ready, { once: true });
    signal2.addEventListener("abort", aborted, { once: true });
  });
}
async function waitForBuffer(channel, bytes, signal2) {
  signal2.throwIfAborted();
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > HIGH_WATERMARK - LOW_WATERMARK) {
    throw new RangeError("\u5757\u957F\u5EA6\u8D85\u51FA\u53D1\u9001\u7F13\u51B2\u533A\u5BB9\u91CF");
  }
  channel.bufferedAmountLowThreshold = LOW_WATERMARK;
  while (channel.readyState === "open" && channel.bufferedAmount + bytes > HIGH_WATERMARK) {
    await waitForEvent(channel, "bufferedamountlow", signal2);
  }
  signal2.throwIfAborted();
  if (channel.readyState !== "open") throw new Error("\u4F20\u8F93\u901A\u9053\u5DF2\u5173\u95ED");
}
var SendWindow = class extends EventTarget {
  sent = 0;
  acked = 0;
  limit = WINDOW_BLOCKS;
  get hasCredit() {
    return this.sent - this.acked < this.limit;
  }
  setLimit(blocks) {
    if (!Number.isInteger(blocks) || blocks < 1 || blocks > WINDOW_BLOCKS) throw new RangeError("\u65E0\u6548\u7684\u53D1\u9001\u7A97\u53E3");
    this.limit = blocks;
    this.dispatchEvent(new Event("credit"));
  }
  acknowledge(blocks) {
    if (!Number.isInteger(blocks) || blocks <= this.acked || blocks > this.sent) throw new Error("\u65E0\u6548\u7684\u5757\u786E\u8BA4");
    this.acked = blocks;
    this.dispatchEvent(new Event("credit"));
  }
  async send(channel, data, messageLimit, signal2) {
    if (!Number.isInteger(messageLimit) || messageLimit < 1) throw new RangeError("\u65E0\u6548\u7684 SCTP \u6D88\u606F\u5927\u5C0F");
    while (true) {
      signal2.throwIfAborted();
      if (!this.hasCredit) await waitForEvent(this, "credit", signal2);
      else {
        await waitForBuffer(channel, data.byteLength, signal2);
        if (this.hasCredit && channel.bufferedAmount + data.byteLength <= HIGH_WATERMARK) break;
      }
    }
    signal2.throwIfAborted();
    for (let offset = 0; offset < data.byteLength; offset += messageLimit) {
      channel.send(data.byteLength <= messageLimit ? data : data.slice(offset, offset + messageLimit));
    }
    this.sent++;
  }
};

// src/client/storage.ts
var MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
function openMemorySink(size) {
  if (size > MEMORY_LIMIT_BYTES) throw new Error("\u6587\u4EF6\u8D85\u51FA 128 MiB \u5185\u5B58\u4E0B\u8F7D\u9650\u5236\uFF0C\u8BF7\u6539\u7528\u4FDD\u5B58\u5230\u78C1\u76D8");
  const pieces = [];
  return {
    async write(data) {
      pieces.push(data);
    },
    async finish() {
      const blob = new Blob(pieces, { type: "application/octet-stream" });
      pieces.length = 0;
      return { kind: "download", blob };
    },
    async abort() {
      pieces.length = 0;
    }
  };
}

// bench/dataplane/bench-entry.ts
var WARMUP_MS = Number(process.env.WARMUP_MS || 2e3);
var REP_MS = Number(process.env.REP_MS || 8e3);
var REPEATS = Number(process.env.REPEATS || 3);
var MB = 1024 * 1024;
var hrtime = () => Number(process.hrtime.bigint()) / 1e6;
var signal = new AbortController().signal;
var noop = () => {
};
function randomBytes(size) {
  const b = new Uint8Array(size);
  let x = 2654435769 | 0;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 255;
  }
  return b;
}
function add(p, k, ms) {
  if (p) p[k] = (p[k] || 0) + ms;
}
var MockChannel = class extends EventTarget {
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 256 * 1024;
  readyState = "open";
  sends = 0;
  bytesSent = 0;
  send(data) {
    this.sends++;
    if (typeof data === "string") this.bytesSent += data.length;
    else this.bytesSent += data.byteLength;
    this.bufferedAmount += typeof data === "string" ? data.length : data.byteLength;
  }
  drain() {
    const before = this.bufferedAmount;
    this.bufferedAmount = 0;
    if (before > this.bufferedAmountLowThreshold) this.dispatchEvent(new Event("bufferedamountlow"));
  }
};
var peakRss = 0;
var peakHeap = 0;
function samplePeak() {
  const m = process.memoryUsage();
  if (m.rss > peakRss) peakRss = m.rss;
  if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
}
async function runLoop(iter, batch, durationMs, phases) {
  const wall0 = hrtime();
  const cpu0 = process.cpuUsage();
  let bytes = 0;
  let ops = 0;
  while (hrtime() - wall0 < durationMs) {
    for (let i = 0; i < batch; i++) {
      bytes += await iter(phases);
      ops++;
    }
    samplePeak();
  }
  const cpu = process.cpuUsage(cpu0);
  return { bytes, ops, wallMs: hrtime() - wall0, cpuMs: (cpu.user + cpu.system) / 1e3 };
}
var scenarios = {
  "hash-native-1m": {
    batch: 8,
    async setup() {
      const blob = new Blob([randomBytes(MB)]);
      const iter = async (p) => {
        const t = hrtime();
        await hashFile(blob, signal, noop);
        add(p, "hashFile", hrtime() - t);
        return MB;
      };
      const explain = async (p) => {
        let t = hrtime();
        const buf = await blob.arrayBuffer();
        add(p, "read.arrayBuffer", hrtime() - t);
        t = hrtime();
        const digest = await crypto.subtle.digest("SHA-256", buf);
        add(p, "subtle.digest", hrtime() - t);
        t = hrtime();
        toHex(new Uint8Array(digest));
        add(p, "toHex", hrtime() - t);
        return MB;
      };
      return { iter, explain };
    }
  },
  "hash-noble-64m": {
    batch: 1,
    async setup() {
      const size = 64 * MB;
      const blob = new Blob([randomBytes(size)]);
      const iter = async (p) => {
        const t = hrtime();
        await hashFile(blob, signal, noop);
        add(p, "hashFile", hrtime() - t);
        return size;
      };
      const explain = async (p) => {
        const hash = sha2562.create();
        for (let start = 0; start < size; start += MB) {
          let t2 = hrtime();
          const buf = await blob.slice(start, Math.min(start + MB, size)).arrayBuffer();
          add(p, "slice.arrayBuffer", hrtime() - t2);
          t2 = hrtime();
          hash.update(new Uint8Array(buf));
          add(p, "noble.update", hrtime() - t2);
        }
        let t = hrtime();
        toHex(hash.digest());
        add(p, "digest+toHex", hrtime() - t);
        hash.destroy();
        return size;
      };
      return { iter, explain };
    }
  },
  "aes-enc": {
    batch: 64,
    async setup() {
      const key = await importKey(randomBytes(32), "encrypt");
      const nonce = randomBytes(8);
      const plain = randomBytes(BLOCK_BYTES).buffer;
      const ciphers = [];
      for (let i = 0; i < 64; i++) ciphers.push(await encryptChunk(encKey, nonce, i, plain));
      let counter = 0;
      const iter = async (p) => {
        const idx = counter++ & 63;
        const t = hrtime();
        await encryptChunk(key, nonce, idx, plain);
        add(p, "encryptChunk", hrtime() - t);
        return BLOCK_BYTES;
      };
      const explain = async (p) => {
        const idx = counter++ & 63;
        let t = hrtime();
        const iv = deriveIv(nonce, idx);
        add(p, "deriveIv", hrtime() - t);
        t = hrtime();
        await crypto.subtle.encrypt({ name: "AES-GCM", iv, tagLength: TAG_BYTES * 8 }, key, plain);
        add(p, "subtle.encrypt", hrtime() - t);
        return BLOCK_BYTES;
      };
      return { iter, explain };
    }
  },
  "aes-dec": {
    batch: 64,
    async setup() {
      const encKey2 = await importKey(randomBytes(32), "encrypt");
      const key = await importKey(randomBytes(32), "decrypt");
      const nonce = randomBytes(8);
      const plain = randomBytes(BLOCK_BYTES).buffer;
      const ciphers = [];
      for (let i = 0; i < 64; i++) ciphers.push(await encryptChunk(encKey2, nonce, i, plain));
      let counter = 0;
      const iter = async (p) => {
        const idx = counter++ & 63;
        const t = hrtime();
        await decryptChunk(key, nonce, idx, ciphers[idx]);
        add(p, "decryptChunk", hrtime() - t);
        return BLOCK_BYTES;
      };
      const explain = async (p) => {
        const idx = counter++ & 63;
        let t = hrtime();
        const iv = deriveIv(nonce, idx);
        add(p, "deriveIv", hrtime() - t);
        t = hrtime();
        await crypto.subtle.decrypt({ name: "AES-GCM", iv, tagLength: TAG_BYTES * 8 }, key, ciphers[idx]);
        add(p, "subtle.decrypt", hrtime() - t);
        return BLOCK_BYTES;
      };
      return { iter, explain };
    }
  },
  "send-pipeline": {
    batch: 1,
    async setup() {
      const size = 64 * MB;
      const blocks = size / BLOCK_BYTES;
      const blob = new Blob([randomBytes(size)]);
      const key = await importKey(randomBytes(32), "encrypt");
      const nonce = randomBytes(8);
      const flow = new SendWindow();
      const channel = new MockChannel();
      const messageLimit = 262144;
      const iter = async (p) => {
        for (let index = 0; index < blocks; index++) {
          const start = index * BLOCK_BYTES;
          let t = hrtime();
          const data = await blob.slice(start, start + BLOCK_BYTES).arrayBuffer();
          add(p, "slice+arrayBuffer", hrtime() - t);
          t = hrtime();
          const enc = await encryptChunk(key, nonce, index, data);
          add(p, "encryptChunk", hrtime() - t);
          t = hrtime();
          await flow.send(channel, enc, messageLimit, signal);
          add(p, "flow.send", hrtime() - t);
          t = hrtime();
          channel.drain();
          flow.acknowledge(flow.sent);
          add(p, "drain+ack", hrtime() - t);
          if ((index & 127) === 0) samplePeak();
        }
        return size;
      };
      return { iter, explain: iter };
    }
  },
  "recv-pipeline": {
    batch: 1,
    async setup() {
      const size = 64 * MB;
      const blocks = size / BLOCK_BYTES;
      const blob = new Blob([randomBytes(size)]);
      const expected = await hashFile(blob, signal, noop);
      const encKey2 = await importKey(randomBytes(32), "encrypt");
      const key = await importKey(randomBytes(32), "decrypt");
      const nonce = randomBytes(8);
      const cipher = [];
      for (let index = 0; index < blocks; index++) {
        const data = await blob.slice(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES).arrayBuffer();
        cipher.push(await encryptChunk(encKey2, nonce, index, data));
      }
      const channel = new MockChannel();
      const iter = async (p) => {
        const hasher = createReceivedHash(size);
        const sink = openMemorySink(size);
        for (let index = 0; index < blocks; index++) {
          let t2 = hrtime();
          const plaintext = await decryptChunk(key, nonce, index, cipher[index]);
          add(p, "decryptChunk", hrtime() - t2);
          t2 = hrtime();
          hasher.update(plaintext, index * BLOCK_BYTES);
          add(p, "hash.update", hrtime() - t2);
          t2 = hrtime();
          await sink.write(plaintext);
          add(p, "sink.write", hrtime() - t2);
          t2 = hrtime();
          channel.send(JSON.stringify({ type: "ack", blocks: index + 1 }));
          add(p, "ack.send", hrtime() - t2);
          if ((index & 127) === 0) samplePeak();
        }
        let t = hrtime();
        await hasher.verify(expected);
        add(p, "verify", hrtime() - t);
        await sink.finish();
        return size;
      };
      return { iter, explain: iter };
    }
  },
  "recv-partial": {
    batch: 1,
    async setup() {
      const size = 64 * MB;
      const blocks = size / BLOCK_BYTES;
      const blob = new Blob([randomBytes(size)]);
      const expected = await hashFile(blob, signal, noop);
      const encKey2 = await importKey(randomBytes(32), "encrypt");
      const key = await importKey(randomBytes(32), "decrypt");
      const nonce = randomBytes(8);
      const cipher = [];
      for (let index = 0; index < blocks; index++) {
        const data = await blob.slice(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES).arrayBuffer();
        cipher.push(await encryptChunk(encKey2, nonce, index, data));
      }
      const channel = new MockChannel();
      const iter = async (p) => {
        const hasher = createReceivedHash(size);
        const sink = openMemorySink(size);
        for (let index = 0; index < blocks; index++) {
          const encryptedLength = BLOCK_BYTES + TAG_BYTES;
          const full = cipher[index];
          const split = 32768;
          let t2 = hrtime();
          const fragments = [full.slice(0, split), full.slice(split)];
          add(p, "fragment.slice", hrtime() - t2);
          let ciphertext = full;
          let partial, partialBytes = 0;
          for (const fragment of fragments) {
            if (fragment.byteLength !== encryptedLength) {
              if (!partial) {
                t2 = hrtime();
                partial = new Uint8Array(encryptedLength);
                add(p, "partial.alloc", hrtime() - t2);
              }
              t2 = hrtime();
              partial.set(new Uint8Array(fragment), partialBytes);
              add(p, "partial.copy", hrtime() - t2);
              partialBytes += fragment.byteLength;
              if (partialBytes < encryptedLength) continue;
              ciphertext = partial.buffer;
              partial = void 0;
              partialBytes = 0;
            } else ciphertext = fragment;
          }
          t2 = hrtime();
          const plaintext = await decryptChunk(key, nonce, index, ciphertext);
          add(p, "decryptChunk", hrtime() - t2);
          t2 = hrtime();
          hasher.update(plaintext, index * BLOCK_BYTES);
          add(p, "hash.update", hrtime() - t2);
          t2 = hrtime();
          await sink.write(plaintext);
          add(p, "sink.write", hrtime() - t2);
          t2 = hrtime();
          channel.send(JSON.stringify({ type: "ack", blocks: index + 1 }));
          add(p, "ack.send", hrtime() - t2);
          if ((index & 127) === 0) samplePeak();
        }
        let t = hrtime();
        await hasher.verify(expected);
        add(p, "verify", hrtime() - t);
        await sink.finish();
        return size;
      };
      return { iter, explain: iter };
    }
  }
};
var name = process.argv[2];
if (name === "profile") {
  const order = ["hash-native-1m", "hash-noble-64m", "aes-enc", "aes-dec", "send-pipeline", "recv-pipeline", "recv-partial"];
  for (const n of order) {
    const { iter } = await scenarios[n].setup();
    await runLoop(iter, scenarios[n].batch, Number(process.env.PROFILE_WARMUP_MS || 500), null);
    await runLoop(iter, scenarios[n].batch, Number(process.env.PROFILE_MS || 2500), null);
  }
  console.log("PROFILE-DONE");
} else {
  const scenario = scenarios[name];
  if (!scenario) {
    console.error("unknown scenario", name);
    process.exit(2);
  }
  const { iter, explain } = await scenario.setup();
  await runLoop(iter, scenario.batch, WARMUP_MS, null);
  const reps = [];
  for (let r = 0; r < REPEATS; r++) reps.push(await runLoop(iter, scenario.batch, REP_MS, null));
  let explainResult = null;
  if (explain) {
    const phases = {};
    const res = await runLoop(explain, name.includes("pipeline") || name === "recv-partial" ? 1 : scenario.batch, 1500, phases);
    explainResult = { bytes: res.bytes, phases };
  }
  console.log("RESULT " + JSON.stringify({
    scenario: name,
    reps,
    explain: explainResult,
    peak: { rss: peakRss, heap: peakHeap },
    node: process.version,
    cpu: process.env.HOST_CPU || ""
  }));
}
/*! Bundled license information:

@noble/hashes/esm/utils.js:
  (*! noble-hashes - MIT License (c) 2022 Paul Miller (paulmillr.com) *)
*/
