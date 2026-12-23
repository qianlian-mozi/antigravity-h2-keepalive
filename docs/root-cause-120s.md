# 为什么长流式请求会在 ~120s 断开：根因分析与修复验证

> 测试环境：Windows 11、Node.js v26.14.0、Clash Verge mixed-port `127.0.0.1:7897`、OpenCode CLI 2.6.6（内置 Bun）、T3 Code、`google-ai-plan/gemini-4-neon#high`。测试日期：2026-12-22。

## 1. 问题现象

- 使用 OpenCode / T3 Code 调用 `google-ai-plan/gemini-4-neon`（Neon，高思考强度）处理长评审/长推理任务时，请求经常在约 **120s** 后中断。
- OpenCode 报错：

  ```text
  provider.invalid-output: The provider response ended unexpectedly.
  ```

  随后自动重试；重试若同样超过 120s，会连续失败，最终子任务/会话失败。

- 抓包/代理观测显示：请求返回 HTTP 200，`content-type: text/event-stream`，响应体为 gzip 压缩的 SSE；截断时 gzip 成员不完整，只收到 `interaction.created`、`interaction.status_update`、`step.start`、若干 `step.delta(thought_summary)`，**没有 `interaction.completed` 或其他终止事件**。
- 现象并不稳定：同一会话中有些超过 120s 的请求能正常完成（例如一次 382s 的请求），而另一些在 120.2–121.8s 被截断。

## 2. 实验设计

为区分“Google 服务端超时”“OpenCode 客户端超时”“本地保活代理/Clash 链路问题”，进行了三组实验：

1. **带事件级追踪的隔离保活代理副本**
   - 在独立端口 `127.0.0.1:18768` 运行同一份保活脚本 + Node preload 诊断，隔离证书目录，上游仍走 Clash `127.0.0.1:7897`；不改线上 `18766`。
   - 用独立 `opencode run --standalone ... -m google-ai-plan/gemini-4-neon#high` 复现同类长评审请求。
   - preload 同时记录：下游客户端 TLS socket 事件、上游 H2 session/socket 事件、`Http2Stream.close/destroy` 调用栈、数据块时序和 SSE 事件类型。

2. **绕过 OpenCode 与保活代理的独立对照**
   - 直接 `curl -x http://127.0.0.1:7897` 访问一个无关的公开 SSE 服务：`https://stream.wikimedia.org/v2/stream/recentchange`，`--max-time 140`。
   - 该路径不涉及 OpenCode、T3、保活代理或 Google API，只经过同一条 Clash/订阅节点链路。

3. **修复验证**
   - 在保活脚本副本中把 PING 触发条件从“整连接无活动”改为“上行方向无活动”（`lastUpstreamMs`），其余逻辑不变。
   - 在同一 OpenCode 长请求场景下对比截断时间与日志中的 PING ACK。

## 3. 关键结果

### 3.1 截断来自上游代理链路，而不是 OpenCode 客户端或 Google 先断

- 无修复版本多次长请求在 **120.239–121.779s** 终止。
- 事件级追踪中一条典型请求（17:17:05.723 开始）的顺序：

  ```text
  +0ms       S2 STREAM_START #4 POST /v1beta/interactions:createPerUserQuota
  +15336ms   S2 STREAM_RESPONSE #4 status=200
  +120239ms  UPSTREAM_SOCKET_END #1 readableEnded=true        ← 代理→Clash 的上游 TLS 连接先结束
             RAW_TUNNEL_CLOSE hadError=false                   ← 底层隧道干净关闭
             node:internal/http2/core socketOnClose
               → stream.close(NGHTTP2_CANCEL) / session.close
             （调用栈来自 Node http2 内部，不是保活脚本的 clientRes 分支）
  之后       保活代理才正常结束给 OpenCode 的 HTTP 响应
  ```

- 在此期间客户端 TLS 连接没有提前关闭；保活脚本也没有主动调用 `session.close()` / `session.destroy()` 或触发 PING 超时。
- 该流在截断前最后数据到达时间为 `+118.311s`，共收到 16 个数据块 / 1892 字节（gzip），说明不是长时间无数据，而是“只有下行数据、上行静默”。

### 3.2 无关服务在同一 Clash 链路上也在 ~121s 被切断

- `curl` 直接经 Clash 请求 Wikimedia EventStreams：

  ```text
  http_code=200  time_total=121.112s  size=5905332
  curl: (56) schannel: server closed abruptly (missing close_notify)
  ```

- 该连接不经过保活代理、不经过 OpenCode、不访问 Google，仍在约 121s 被切断，且缺少 TLS close_notify（典型中间链路/代理节点切断特征）。
- 结论：**Clash/订阅节点链路存在约 120s 的“客户端→上游方向无应用数据”静默超时**。

### 3.3 为什么原版保活脚本没有生效

原版脚本的 PING 调度（`createKeepAliveProxy` 内）：

```js
const idleFor = now - entry.lastActivityMs;
if (idleFor >= opts.pingMs && !entry.pingInFlight) {
  session.ping(...);
}
```

- `entry.lastActivityMs` 会被**下行** `h2Stream.on("data")` 持续刷新；长流式响应期间 Google 的 gzip SSE 大约每 15s 就产生数据，因此 `idleFor` 很难达到 `opts.pingMs`（默认 15s），**PING 实际上被下行数据“饿死”了**。
- 但代理节点关心的是**上行方向**（客户端 → 上游）的静默：请求体在请求开始时发送完毕之后，若没有并发请求或 PING，上行应用数据为零；~120s 后节点关闭连接。
- 这解释了为什么“有些长请求成功”：日志中一次 382s 的成功请求期间，同一上游 H2 连接上持续有其他并发请求的 POST 上行，最大间隔约 73s，从未出现 120s 上行静默（这是基于日志时间线的推断，未单独做并发对照）。

### 3.4 修复与验证

修复只改变 PING 的计时基准：

- 新增 `entry.lastUpstreamMs`，只在**上行活动**时刷新：
  - session `connect`；
  - 新流建立（发送请求头）；
  - `clientReq` 的 `data` / `end`（请求体发送）；
  - PING ACK 成功。
- PING 条件改为：

  ```js
  const upstreamIdleFor = now - entry.lastUpstreamMs;
  if (upstreamIdleFor >= opts.pingMs && !entry.pingInFlight) {
    session.ping(...);
  }
  ```

- 默认 `pingMs = 15s`、检查间隔 `5s`，因此活跃长流期间大约每 20s 会发送一次 PING 并收到 ACK，远低于 120s 阈值。

| 运行 | 请求持续时间 | PING 观测 | 结果 |
|---|---|---|---|
| 无修复对照（多次） | 120.239–121.779s | 长流期间无 `活跃流=1` 的 PING ACK | 在 ~120s 被切断 |
| 修复副本（`lastUpstreamMs`） | **139.89s**（18:40:30.775 开始，18:42:50.665 结束） | 收到 7 次 `♥ PING ACK ... (活跃流=1)`，约每 20s 一次 | 越过 120s 阈值，未被链路切断 |

说明：修复验证中，测试脚本在确认“活跃流持续超过 120s 且有 PING ACK”后主动停止了 CLI（约 140s 处），因此没有等待模型自然完成；`run.out.log` 末尾的 `Transport: ECONNRESET` 是测试 harness 停止进程的副作用，不是链路故障。随后补丁已部署到线上 `127.0.0.1:18766` 常驻保活服务，并通过 `GET https://generativelanguage.googleapis.com/`（H2 404）与空闲 PING ACK 做了冒烟验证。

## 4. 边界与未验证项

- 本修复解决的是**代理链路上的上行静默/连接空闲超时**，不解决：
  - Google 侧业务错误（如 `service_unavailable`、429、配额/限流）；
  - 客户端自身超时（如 `headerTimeout` / `chunkTimeout`）；
  - 代理节点禁用 HTTP/2、返回 GOAWAY、TLS 握手失败、节点直接阻断长连接等其他故障。
- 不同订阅节点/网关的超时阈值可能不同（原视频提到约 30s，本机实测约 120s）。PING 间隔必须小于链路阈值；可通过 `--ping <秒>` 或环境变量 `H2_PING_INTERVAL_MS` 调小（例如 `--ping 10`）。
- 本次验证只在 Windows + Node.js + Clash Verge + OpenCode/T3 Code 环境完成；macOS 版保活脚本（社区 ysjhkmj 移植）未包含本修复，也未测试。
- 保活代理会在本机生成自己的 MITM CA，仅通过环境变量注入客户端，不写入系统信任库；请勿泄露 `%LOCALAPPDATA%\AntigravityH2KeepAlive\certs` 目录（尤其是私钥）。
- 诊断期间记录的是公开模型事件类型与耗时，不包含 token、cookie 或完整模型输出。
