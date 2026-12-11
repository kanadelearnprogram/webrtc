# 数学建模与验证

字节数采用 B，KiB 与 MiB 采用二进制单位。浮点算例按绝对误差 1e-6 验证，概率先放大到便于比较的数量级。整数用精确断言。

## 1. 传输规划

令 S 为文件字节数，B 为固定明文块大小，R 为 RTT 毫秒值，T 为可用窗口字节数。假设每个 RTT 可以确认一个完整窗口，同一时刻只有该窗口内的数据占用缓冲。模型省略协议开销、处理时间和传输启动。

1. 窗口只能容纳完整块，因此 N = floor(T / B)。
2. 每轮理论上最多传 N × B 字节，换算到每秒得 U = 1000 × N × B / R B/s。
3. 以连续理想吞吐发送 S 字节至少需要 D = 1000 × S / U 毫秒。末轮可能只填入部分窗口，因此很小的文件可以得到低于一个 RTT 的理论下界。

S、B、T 需为安全整数，S 与 T 非负，B 为正。R 需为有限正数。空文件 D = 0。非空文件在 T < B 时没有可用窗口，返回不可行、零吞吐和无限用时。

算例采用 S = 100 MiB、B = 65,536 B、R = 50 ms、T = 262,144 B，得到 N = 4、U = 5,242,880 B/s、D = 20,000 ms。单块在 R = 50 ms 且 T = B 时得到 D = 50 ms。模型参数 T 可代入浏览器低水位作简化估算。运行时另外设置包含 16 B GCM 标签的发送高水位，并从接收端累计确认中获取实际额度。

实现为 [model.ts](src/shared/math/model.ts) 的 `estimateTransferPlan`，算例见 [math.test.ts](tests/unit/math.test.ts)。

## 2. 自适应发送窗口

W 为最多可发送而尚未收到确认的块数。约每 250 ms 检查是否能探测 RTT，仅接受有序且间隔至少 200 ms 的样本。令 q 为本次 `bufferedAmount`，L = 262,144 B。当 q ≥ L 且 RTT ≥ 200 ms，或 q 和上次观测的缓冲量都 ≥ L 时，W' = max(2, floor(W / 2))。q ≤ L / 2 时，W' = min(8, W + 1)。其余区间保持 W。应用层探测往返时间会包含排队和接收端处理的耗时。稳定高 RTT 且队列低的连接可以保持足够的在途数据。分离增长与收缩阈值可减少边界附近来回切换。

令 P 为最大密文块字节数，H 为发送高水位，L 为发送低水位。P = 65,536 + 16 = 65,552 B，H = 8P = 524,416 B，L = 262,144 B。每个完整块入队前检查当前队列加该块不超过 H，且 `sent - acked < W`。因此 W × P ≤ H，且 P ≤ H − L。后一个条件保证因容量不足而等待时，队列必在低水位上方，下降到低水位后有空间提交一整块。窗口缩小后，已有块仍可被确认，新块要等在途值低于新窗口。接收端完成解密、哈希更新和输出写入才确认，因此接收端变慢时可通过同一额度把积压限制在 8 个块量级。取消与完成消息可能比最后一次记录的文件队列峰值多占一个短帧。

算例从 W = 8 起，每隔 250 ms 采到 RTT = 250 ms。前两个样本缓冲量均为 L，后两个样本缓冲量均为 0，可得 8 → 4 → 2 → 3 → 4。若四次观测的缓冲量都为 0，则 W 持续为 8。中间区、无效采样和短间隔保持状态。量化窗口对队列的影响时，用同一调度器和相同的 16 块输入。8 块与 2 块窗口峰值分别为 524,416 B、131,104 B，降幅为 1 − 131,104 / 524,416 = 75%。

实现见 [adaptive.ts](src/shared/math/adaptive.ts) 和 [flow.ts](src/client/flow.ts)，状态与量化算例见 [adaptive.test.ts](tests/unit/adaptive.test.ts) 和 [flow.test.ts](tests/unit/flow.test.ts)。

## 3. IV 包含的索引容量与碰撞

每个 IV 为固定 8 字节 nonce 与索引的无符号 32 位大端编码拼接。固定 nonce 下，不同索引的后 4 字节不同，因此单次传输内的 IV 唯一。索引从 0 到 2³² − 1，可表示 2³² 个块。块数为 ceil(S / B)，空文件为 0 块。64 KiB 时的索引容量为 2³² × 65,536 = 281,474,976,710,656 B，即 256 TiB，实际运行受浏览器、文件系统和密钥数据使用限制约束。

假定各次 nonce 均匀独立。n 个样本组成 n(n − 1)/2 对，每对碰撞概率为 2⁻⁶⁴。泊松近似给出至少一次碰撞的概率 p ≈ 1 − exp[−n(n − 1)/2⁶⁵]。实现用 `expm1` 保留小概率的有效位。n = 0 或 1 时概率为 0。n = 10³ 时约为 2.71 × 10⁻¹⁴，n = 10⁶ 时约为 2.71 × 10⁻⁸。每次传输新生成独立的 AES 密钥，IV 唯一性的安全约束作用于同一密钥下。

实现见 [model.ts](src/shared/math/model.ts) 的 `analyzeIvCapacity`、[protocol.ts](src/shared/protocol.ts) 和 [crypto.ts](src/client/crypto.ts)。算例见 [math.test.ts](tests/unit/math.test.ts) 与 [protocol.test.ts](tests/unit/protocol.test.ts)。

## 4. AES-GCM 与 SHA-256

AES-GCM 标签为 128 位。对未知标签的一次均匀猜测命中率是 2⁻¹²⁸ ≈ 2.94 × 10⁻³⁹。针对修改消息的 GCM 伪造还受 GHASH 输入长度和密钥使用情况影响。无 AAD 且密文正文为 C 字节时，GHASH 输入有 b = ceil(C / 16) + 1 个 128 位块，包括末尾长度块。NIST SP 800-38D 附录 B 讨论的单次针对性攻击近似量级为 b / 2¹²⁸。64 KiB 时 b = 4,097，约 1.20 × 10⁻³⁵。这一估计依赖攻击模型、密钥和 nonce 条件。本工具首次解密失败即中止，且每个文件重新生成密钥。 [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final)

在把 SHA-256 输出近似为独立均匀的 256 位值时，随机错误文件命中一个固定预期摘要的概率为 2⁻²⁵⁶ ≈ 8.64 × 10⁻⁷⁸。若比较任意不同输入之间的碰撞，样本对数量会随 n 增长，可使用上一节的生日近似并将 nonce 位数换成 256。应用层逐块认证由 AES-GCM 提供，整文件摘要校验可检测错误重组、截断和内容变化。接收端从对端取得预期摘要，因此摘要本身无法验证发送者身份或证明文件来自独立的可信来源。 [NIST FIPS 180-4](https://csrc.nist.gov/pubs/fips/180-4/upd1/final)

实现见 [model.ts](src/shared/math/model.ts) 的 `securityEstimates`、`birthdayCollisionProbability` 和 [crypto.ts](src/client/crypto.ts)。数值见 [math.test.ts](tests/unit/math.test.ts)，加解密与摘要成功、失败的实际路径见 [protocol.test.ts](tests/unit/protocol.test.ts)。

## 5. 进度、速度和剩余时间

S 为总字节数，R 为已写入或对端已确认的字节数。每次取样使用相邻样本的字节差和耗时，瞬时速度 u = 1000 × Δbytes / Δms。用指数移动平均 v = α × v_prev + (1 − α) × u 平滑，并用 ETA = max(0, S − R) / v 估计剩余秒数。

应用在至少 200 ms 的间隔更新速度，首个有效速度直接采用瞬时值，后续 α = 0.8。这样单个采样只替换约 20% 的旧估计。直接调用模型接受 0 ≤ α < 1。剩余字节为零时 ETA 为 0，即使速度为零或已收字节大于 S。还有剩余字节且速度为零时 ETA 为无穷，界面显示待估算。

算例 S = 1,000 B、R = 200 B、旧速度 100 B/s、瞬时速度 300 B/s，得到 v = 140 B/s，ETA ≈ 5.714286 s。恒定 300 B/s 输入反复更新后收敛到 300 B/s。

公式实现见 [model.ts](src/shared/math/model.ts) 的 `instantaneousSpeed` 和 `estimateEta`，应用采样见 [session.ts](src/client/session.ts)，算例见 [math.test.ts](tests/unit/math.test.ts)。
