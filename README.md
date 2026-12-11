# 直传 · WebRTC P2P 加密文件传输工具

两个浏览器使用六位房间码配对，通过 WebRTC DataChannel 传输文件。页面显示接收进度、平滑速度、剩余时间和最终的 SHA-256 摘要。发送端另外显示浏览器报告的发送缓冲峰值。

## 运行

使用 Node.js 20 或更新的 LTS、npm 和近期版 Chrome。Windows PowerShell 若阻止运行 npm 的 PowerShell 脚本，可以用 `npm.cmd` 执行相同命令。

```sh
npm install
npm run dev
```

打开终端显示的地址，默认是 `http://localhost:5173`。在第一个标签页选择一个文件并点击「创建房间」，等待 SHA-256 计算完成后复制房间码。在第二个标签页输入房间码并点击「加入房间」。看到文件名后点击「选择保存位置」。需要浏览器下载时，在加入房间前勾选「使用浏览器下载」。在支持流式保存的 Chrome 中，大文件请使用默认选项。界面在校验通过后保存文件，或发起下载并保留「再次下载」链接。

`npm run build` 生成前端产物。执行 `npm exec vite preview -- --port 5174` 可在本机预览产物及配套信令。开发和预览服务由 Vite 的 HTTP 服务和 Node.js 的 `ws` 共用端口。

## 手机通过同一 Wi-Fi 访问

电脑继续运行 `npm run dev`。在另一个 PowerShell 7.4 或更高版本的终端中启动局域网 HTTPS 入口，把示例 IP 换成电脑 Wi-Fi 网卡的 IPv4 地址。

```powershell
.\scripts\lan.ps1 -ListenAddress 192.168.18.8
```

手机和电脑连接同一 Wi-Fi。将脚本打印的 `webrtc-ca.cer` 复制到手机并信任证书，然后用手机浏览器打开脚本打印的 HTTPS 地址，默认端口为 5443。电脑打开 `http://localhost:5173`，两端使用同一个房间码。Android 在系统设置的凭据菜单中选择安装「CA 证书」。iPhone 安装证书描述文件后，在「设置 → 通用 → 关于本机 → 证书信任设置」开启完全信任。 [Android 证书说明](https://developer.android.com/reference/android/security/KeyChain#createInstallIntent()) · [Apple 证书信任说明](https://support.apple.com/en-us/102390)

脚本只监听指定的局域网 IPv4 地址，提供构建后的页面，并将 `/signal` 转给电脑的现有房间服务。文件仍通过 WebRTC 传输。证书有效期为 90 天，脚本重启时会复用有效证书。电脑 IP 变化或重新生成证书后，手机需信任新证书。若同一 Wi-Fi 下仍连接超时，检查访客 Wi-Fi 是否隔离设备，以及 Windows 防火墙是否允许 Node.js 的 TCP 入站连接。

同一子网内使用此入口配对时，信令服务会为浏览器提供的 `.local` UDP 主机候选补充一个 IPv4 候选。地址取自 HTTPS/WebSocket 连接使用的局域网地址，候选仅发送给当前房间的对端。在 STUN 不可用、Wi-Fi 无法解析 mDNS 时，浏览器仍可尝试 IPv4 直连。若网页能打开但 ICE 连接失败，确认手机允许浏览器访问本地网络，并检查 Wi-Fi 的设备隔离和两端防火墙的 UDP 策略。

## 测试

### Sites Worker 与 D1

`npm run dev` 使用 Node.js WebSocket 信令。`npm run build:sites` 使用 Sites 模式构建 Vite 页面，并将页面、资源和同源 HTTPS 信令 API 打包到 `dist/server/index.js`。站点清单启用 D1 的 `DB` 绑定，构建产物的 `dist/.openai/drizzle/` 包含房间和信令表迁移。

Sites 版本继续使用六位房间码。创建和加入分别返回独立成员令牌，数据库保存令牌摘要。接收席位通过一次带条件的 SQL 更新占用。配对后，成员发送经过校验的 `offer`、`answer` 和 ICE 候选，并约每 700 ms 按递增序号拉取对端消息。DataChannel 打开便停止轮询，文件继续走原加密传输通道。房间十分钟后失效，在后续创建房间时分批清理。

使用 Node.js 22.12 或更新版本，可以用本地 Wrangler 和 D1 验证 Worker。下面的测试命令会构建、迁移本地 D1、启动 Worker，并验证并发加入、成员权限、信令路由和两页浏览器的实际传输。

```sh
npx playwright install chromium
npm run test:sites
```

如果需要手动预览 Worker，执行以下命令，在两页打开 Wrangler 显示的地址。

```sh
npm run build:sites
npx --yes --package=wrangler@4.166.0 -- wrangler d1 migrations apply DB --local --config wrangler.sites.jsonc
npx --yes --package=wrangler@4.166.0 -- wrangler dev --local --config wrangler.sites.jsonc
```

托管时由 Sites 注册站点并在 `.openai/hosting.json` 写入返回的 `project_id`，再构建发布版本。`wrangler.sites.jsonc` 配置本地验证数据库，托管数据库由 Sites 绑定。发布后的两端仍须具备可达的 WebRTC 路径，网络限制直连时可单独配置 TURN。

### 本地 WebSocket 版

```sh
npm run typecheck
npm run test:unit
npx playwright install chromium
npm run test:e2e
```

末条命令启动独立的 Vite 和信令服务，覆盖 1 MiB 下载、100 MiB 与 500 MiB 流式保存、错误路径和扩展协商。用例会生成加起来约 601 MiB 的随机测试文件数据，浏览器临时目录还需要保存空间。大文件用例把系统选择器入口替换为 Chrome 的 OPFS 文件句柄，后续写入使用真实的 `createWritable()`；测试使用原生 SHA-256 逐一核对保存后的每个 1 MiB 范围。Playwright 结果在 `test-results/`。可以设置 `PLAYWRIGHT_PORT` 替换默认测试端口 43173。

使用已安装的桌面 Chrome 可在 PowerShell 直接运行以下命令。

```powershell
$env:PLAYWRIGHT_BROWSER_CHANNEL = 'chrome'
npm run test:e2e
Remove-Item Env:PLAYWRIGHT_BROWSER_CHANNEL
```

## 手工验收

1. 在两个标签页传输一个小文件。核对两端显示的 SHA-256，并用 `Get-FileHash <文件路径> -Algorithm SHA256` 或 `sha256sum <文件路径>` 独立核对源文件与保存文件。
2. 在开发者工具的 Network → WS 中检查 `/signal` 的消息。建房、加入、配对、SDP 和 ICE 都是 JSON 文本帧。文件名、文件摘要、密钥和二进制文件块出现在 DataChannel 应用协议中。服务器没有文件日志或上传路由。
3. 以默认的磁盘保存模式分别发送 100 MiB 与 500 MiB 的文件。核对摘要，观察发送缓冲峰值是否保持在 524,416 B 以内。峰值采样发生在文件块入队之后。
4. 用第三个标签页加入已配对的房间以验证「房间已满」。关闭其中一个活动页可以观察另一端提示断线。在「选择保存位置」阶段取消传输，观察两端状态。篡改与哈希失败路径由自动化用例复现。

## 两层协议

信令端点为同源 `/signal`，按页面协议选用 WebSocket 或 TLS WebSocket。每房间生命周期中有一个发送方，最多配对一个接收方。任一端离开后撤销房间。服务端以随机数生成六位 ASCII 大写字母数字码，允许 `create`、`join`、`offer`、`answer` 和 `ice-candidate`，返回 `created`、`paired`、`peer-disconnected` 或带错误码的 `error`，并限制帧长度和字段形状。

文件通道为可靠、有序的 `encrypted-file-v1`。一条传输的正常顺序如下。

| DataChannel 消息 | 方向 | 内容与约束 |
| --- | --- | --- |
| `meta` | 发 → 收 | 版本、文件名、字节数、MIME、总块数、块大小、整文件 SHA-256 和 8 B nonce。哈希与 nonce 使用十六进制。可带自适应能力。 |
| `key` | 发 → 收 | 每次随机生成的 32 B AES 密钥，以十六进制放在 DTLS 保护的通道上。 |
| `ready` | 收 → 发 | 密钥导入且输出目标准备就绪。可接受自适应能力。 |
| 二进制 | 发 → 收 | AES-256-GCM 密文和 16 B 标签。文件块最多 64 KiB，IV 为 8 B nonce 拼接 4 B 大端索引。遇到 SCTP 单帧上限时，有序发送同一块的连续密文片段。 |
| `ack` | 收 → 发 | 递增的累计块数。接收端解密、记录摘要输入并写入保存流或内存后确认。 |
| `ping`、`pong` | 双向 | 扩展协商成功后用于测量数据通道往返时间。 |
| `done` | 发 → 收 | 全部密文已入队。接收端校验计数和整文件摘要，通过后提交输出。 |
| `verified` | 收 → 发 | 输出已写入或已生成可下载的 Blob。发送端此时显示校验通过。 |
| `error`、`cancel` | 双向 | 结束传输，尝试通知对端，停止异步任务并释放连接和计时器。 |

发送端同时受 DataChannel 高低水位与应用层确认窗口约束。空文件携带零块，仍走密钥、准备、结束和校验流程。接收端将块写入暂存流，整文件校验通过后关闭并提交流。失败时中止未提交的流。Chrome 的选择器可能会预先创建一个空文件，写入中止后该空文件仍可能存在。 [Chrome File System Access 文档](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)

## 数学验证

`npm run test:unit` 包含传输规划、AIMD 状态机、IV 容量与碰撞、GCM 与 SHA-256 安全量级及 EMA/ETA。推导、边界、数值与测试路径见 [MATH.md](MATH.md)。

## 扩展演示

发送和接收页面默认启用「自适应发送窗口」。双方勾选时协商成功，传输状态卡显示当前窗口。任一方取消勾选即使用基础的 8 块窗口。设置 `VITE_ADAPTIVE=0` 后重新启动 Vite，可以把默认值改成关闭。探测未响应时会回到固定窗口，已有块与正在接收的文件继续处理。

运行 `npm run test:unit -- -t "高 RTT"` 对照两种情况。发送缓冲持续有积压时，自适应窗口可以缩小缓冲峰值。发送缓冲已经排空时，即使 RTT 偏高，也能保持或恢复 8 块窗口。候选评分、状态机和量化方法见 [DESIGN.md](DESIGN.md)。

## 设计取舍与已知限制

- WebCrypto 提供 AES-GCM 和不超过 8 MiB 的 SHA-256。Chrome 的 `SubtleCrypto.digest()` 需要完整缓冲区。超过 8 MiB 的文件使用 `@noble/hashes` 增量计算同一种 SHA-256，发送端每次读最多 1 MiB，接收端逐块更新。这样可以在计算整文件摘要时限制内存峰值。 [W3C WebCrypto 规范](https://www.w3.org/TR/webcrypto/#SubtleCrypto-method-digest) · [noble-hashes](https://github.com/paulmillr/noble-hashes)
- 请在 `localhost` 或 HTTPS 安全上下文运行。不同设备传输需要两端可访问同一个信令地址，默认使用 Google 公共 STUN。设置 `VITE_STUN_URL` 可以替换 STUN 地址，空值关闭。遇到无法直连的 NAT 或防火墙，需要部署并接入 TURN。项目当前实现的是直连和单文件传输，连接中断后重新建房并重发。
- 房间码用于配对。应用层 AES 密钥通过 DataChannel 传送，其机密性依赖 WebRTC DTLS 与信令可信性。应用未附加对端身份验证、独立指纹比对或文件签名。SHA-256 比对接收结果与发送方宣告的摘要。GCM 和 SHA-256 的安全边界及数值见 [MATH.md](MATH.md#4-aes-gcm-与-sha-256)。 [W3C WebRTC 规范](https://www.w3.org/TR/webrtc/)
- 浏览器下载模式在内存里重组 Blob，文件大小上限为 128 MiB。500 MiB 流式验收使用 Chrome 的文件写入能力和足够的磁盘空间。本地开发信令服务使用进程内房间表，公网部署需要额外的访问和请求频率控制。

## 实测结果

| 检查 | 结果 |
| --- | --- |
| TypeScript strict、Vite 构建和预览信令 | 通过 |
| Vitest | 24 项通过，另外用 Node.js 20 运行了单元套件 |
| Playwright Chromium | 11 项通过，覆盖信令、密文、哈希失败、取消和扩展协商 |
| Sites Worker 与本地 D1 | 2 项通过，覆盖并发配对、成员权限、信令顺序和 1 MiB 加密传输的 SHA-256 |
| 1 MiB 随机文件 | 下载文件的独立 SHA-256 与源文件一致，信令帧全为 JSON |
| 100 MiB 固定窗口、500 MiB 自适应窗口 | 均完成流式写入和逐段核对，发送缓冲峰值均为 524,416 B |
| 高 RTT 且有积压的模拟 | 固定窗口 524,416 B，自适应窗口 131,104 B，峰值下降 75%，两组各发送 16 块 |

另用已安装的 Chrome 157 验证了大文件流式写入、密文篡改与传输中取消。最终测试无失败。流式自动化使用 OPFS 文件句柄，系统文件选择器的交互和公网跨设备传输留作手工验收。

局域网回归用桌面 Chrome 模拟手机页面，关闭 STUN 并使两端的 mDNS 候选均无法解析。补充 IPv4 候选后，电脑的 localhost 入口和局域网 HTTPS 入口完成文件传输，SHA-256 一致。实体手机上的 ICE 协商仍需实测。

## 目录

- `src/client/` 包含界面、WebRTC、传输状态、加密和保存逻辑。
- `src/server/` 包含运行在 Node.js 的 WebSocket 信令。
- `src/shared/` 包含协议类型、常量、校验和数学模型。
- `tests/unit/` 与 `tests/e2e/` 分别用于数学、信令和传输单元测试，以及双页面浏览器验收。

Vite 配置同时挂载信令，因此项目只需要一个启动命令和一个本地端口。
