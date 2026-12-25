# Antigravity / OpenCode H2 心跳保活代理

> 修复 Antigravity 长思考时的 `EOF` 断流，以及 OpenCode / T3 Code 调用 Gemini（`google-ai-plan/gemini-4-neon` 等）长流式请求约 120 秒报 `The provider response ended unexpectedly.` / `incomplete-stream` 的问题。

[English README](README.en.md) · [根因与验证报告](docs/root-cause-120s.md) · [Attribution / NOTICE](NOTICE.md) · [MITNC-1.0 License](LICENSE)

---

## 这个仓库解决什么问题

使用 OpenCode / T3 Code + `google-ai-plan/gemini-4-neon`（高思考强度）处理长评审、长推理任务时，经常遇到：

- 请求大约在 **120 秒** 后被截断，OpenCode 报：

  ```text
  provider.invalid-output: The provider response ended unexpectedly.
  ```

- 自动重试若仍超过 120 秒，会连续失败；T3 Code 里表现为 Neon 子智能体反复重试后失败。
- 请求本身返回了 HTTP 200 和 SSE 流，但流在 `interaction.completed` 之前就结束了。
- 同一会话里有些超过 120 秒的请求又能成功，看起来时好时坏。

**根因**：这条代理链路（`Clash Verge → 订阅节点`）存在约 **120 秒的“上行方向静默”超时**。长流式响应期间，下行 SSE 数据持续到达，但客户端上行在 POST 请求体发送完之后就没有应用数据了；原版保活脚本的 PING 只看“整条连接有没有任何活动”，被下行数据不断刷新，导致长流期间根本不发 PING，于是约 120 秒后连接被代理节点切断。

**修复**：在原社区保活脚本上，把 PING 调度改为按**上行方向静默时长**触发（`lastUpstreamMs`）。长流期间大约每 20 秒发送一次 HTTP/2 PING，保持上行方向有字节流动，连接不再被 120 秒超时切断。

详细实验、事件级追踪、对照实验与边界见 [docs/root-cause-120s.md](docs/root-cause-120s.md)。

---

## 实测对比

测试环境：Windows 11、Node.js v26.14.0、Clash Verge mixed-port `127.0.0.1:7897`、OpenCode CLI 2.6.6、`google-ai-plan/gemini-4-neon#high`（2026-12-22）。

| 运行 | 请求持续时间 | PING 观测 | 结果 |
|---|---|---|---|
| 原版脚本（多次长流对照） | 120.239–121.779s | 长流期间无 `活跃流=1` 的 PING ACK | 约 120s 被链路切断 |
| 无关服务对照（直接经 Clash 访问 Wikimedia EventStreams） | 121.112s | — | 同样被切断（`missing close_notify`），证明是公共代理链路问题 |
| 修复副本（`lastUpstreamMs`） | **139.89s** | 7 次 `♥ PING ACK ... (活跃流=1)`，约每 20s 一次 | 越过 120s 阈值，未被链路切断 |

> 修复验证中，测试脚本在确认“活跃流越过 120s 且持续有 PING ACK”后主动停止了 CLI（约 140s 处），因此未等待模型自然完成；随后补丁已部署到常驻 `127.0.0.1:18766` 服务并通过转发与 PING 冒烟验证。

---

## 工作原理

```text
OpenCode / T3 Code / Antigravity
        │  HTTPS (本地 CA，仅注入到目标进程)
        ▼
127.0.0.1:18766  本地保活代理
  - 仅 MITM 3 个 Google AI 域名，其余域名纯 TCP 透传
  - 上游升级为 HTTP/2（ALPN h2），经 Clash 访问 Google
  - 上行静默 ≥ pingMs 时发送 HTTP/2 PING（默认 15s 阈值，约 20s 一次）
        │
        ▼
Clash / 代理节点 (默认自动探测 127.0.0.1:7897) ──► Google AI 端点
```

与原版社区脚本（[B 站 BV1BjCMz1ESk](https://www.bilibili.com/video/BV1BjCMz1ESk/)）相比，核心差异只有 PING 调度：

```js
// 原版：下行 SSE 数据会刷新 lastActivityMs，长流期间 PING 被“饿死”
const idleFor = now - entry.lastActivityMs;
if (idleFor >= opts.pingMs && !entry.pingInFlight) { ... }

// 修复后：只按上行方向静默时长触发 PING
const upstreamIdleFor = now - entry.lastUpstreamMs;
if (upstreamIdleFor >= opts.pingMs && !entry.pingInFlight) { ... }
```

`lastUpstreamMs` 仅在以下上行活动时刷新：session `connect`、新流建立（发送请求头）、请求体 `data` / `end`、PING ACK。

其余原有能力保持不变：本地 CA 自动生成（不写入系统信任库）、仅监听 `127.0.0.1`、只对目标 Google AI 域名做 MITM、PING 10 秒超时销毁、空闲连接 10 分钟释放、非目标域名纯 TCP 透传。

---

## 仓库结构

```text
antigravity-h2-keepalive/
├─ keepalive/
│  ├─ Antigravity_H2_KeepAlive.cmd   # 修复后的单文件保活代理（内嵌 JS，45KB）
│  ├─ run_cmd_as_node.js             # 用 Node 运行 .cmd 内嵌 JS 的启动器
│  ├─ start_keepalive_18766.cmd      # 前台启动（端口 18766，写日志）
│  ├─ start_keepalive_hidden.vbs     # 隐藏窗口启动（自启用）
│  ├─ restart_keepalive_18766.ps1    # 安全重启（只停 18766 上的保活进程）
│  └─ restart_keepalive_18766.cmd    # 双击重启入口
├─ diagnostics/
│  └─ probe_idle.js                  # 探测你的代理链路空闲/上行静默超时
├─ docs/
│  └─ root-cause-120s.md             # 根因分析、实验设计与验证数据
├─ README.md / README.en.md
├─ NOTICE.md                         # 原社区作者署名与许可说明
└─ LICENSE                           # MITNC-1.0 (MIT + NO CLAUDE)
```

---

## 快速开始（Windows）

### 前置条件

- Windows 10/11
- [Node.js](https://nodejs.org/)（实测 v26.14.0；原脚本也可回退使用 Antigravity 自带 Electron Node）
- 一个可用的本地代理，例如 Clash Verge（默认 mixed-port `127.0.0.1:7897`）。代理不在 7897 时可用 `--upstream http://127.0.0.1:<端口>` 指定。

### 1. 启动保活代理

```powershell
git clone https://github.com/qianlian-mozi/antigravity-h2-keepalive.git
cd antigravity-h2-keepalive
```

可以直接在仓库的 `keepalive` 目录运行，也可以复制到固定目录（例如 `%USERPROFILE%\.t3\tools\antigravity-h2-keepalive`）后再运行：

```powershell
# 可选：复制到固定目录
$dir = "$env:USERPROFILE\.t3\tools\antigravity-h2-keepalive"
New-Item -ItemType Directory -Force $dir | Out-Null
Copy-Item .\keepalive\* $dir -Force

# 前台启动（首次启动会在 %LOCALAPPDATA%\AntigravityH2KeepAlive\certs 生成本地 CA）
& "$dir\start_keepalive_18766.cmd"

# 或者：后台隐藏启动 / 安全重启
wscript.exe "$dir\start_keepalive_hidden.vbs"
# 或双击 / 运行：
powershell -NoProfile -ExecutionPolicy Bypass -File "$dir\restart_keepalive_18766.ps1"
```

> 提示：`restart_keepalive_18766.ps1` 通过 WMI（`Win32_Process.Create`）拉起代理，新进程父级为 `WmiPrvSE`，不挂在当前调用方的进程树下。这样即使从 T3 Code 等 IDE/Agent 会话内触发重启，之后关闭/归档该会话（进程树清理）也不会连带杀掉保活代理。若 WMI 受限（返回权限错误），可改用 `wscript.exe "$dir\start_keepalive_hidden.vbs"` 或前台 `start_keepalive_18766.cmd` 启动。

如果代理不在 `127.0.0.1:7897`，直接运行脚本并传参（`start_keepalive_18766.cmd` 也支持追加参数）：

```powershell
& "$dir\start_keepalive_18766.cmd" --upstream http://127.0.0.1:7890
# 或前台直接运行：
& "$dir\Antigravity_H2_KeepAlive.cmd" --no-launch --port 18766 --upstream http://127.0.0.1:7890
```

验证日志 `keepalive-18766.log` 出现：

```text
[HH:MM:SS.mmm] 本地保活代理已监听 http://127.0.0.1:18766
```

本地 CA 证书路径（首次启动自动生成）：

```text
%LOCALAPPDATA%\AntigravityH2KeepAlive\certs\ca_cert.pem
```

### 2. 让 OpenCode 走保活代理

PowerShell 示例（只对当前终端/进程生效，不改系统代理）：

```powershell
$ca = "$env:LOCALAPPDATA\AntigravityH2KeepAlive\certs\ca_cert.pem"
$env:HTTPS_PROXY = "http://127.0.0.1:18766"
$env:HTTP_PROXY  = "http://127.0.0.1:18766"
$env:NO_PROXY    = "127.0.0.1,localhost,::1"   # 如有局域网服务，把其 IP/域名也加进来
$env:NODE_EXTRA_CA_CERTS = $ca
$env:SSL_CERT_FILE = $ca
$env:NODE_USE_ENV_PROXY = "1"

opencode run --standalone --agent build -m google-ai-plan/gemini-4-neon#high "你的长任务提示词"
```

### 3. 让 T3 Code 走保活代理（可选）

在 T3 Code 的 `settings.json` 中通过 provider 级环境变量接入（不同版本字段名以实际版本为准；示例路径请替换为你的用户目录）：

```json
{
  "providerInstances": {
    "opencode": {
      "environment": {
        "HTTPS_PROXY": "http://127.0.0.1:18766",
        "HTTP_PROXY": "http://127.0.0.1:18766",
        "NO_PROXY": "127.0.0.1,localhost,::1",
        "NODE_EXTRA_CA_CERTS": "C:\\Users\\<you>\\AppData\\Local\\AntigravityH2KeepAlive\\certs\\ca_cert.pem",
        "SSL_CERT_FILE": "C:\\Users\\<you>\\AppData\\Local\\AntigravityH2KeepAlive\\certs\\ca_cert.pem"
      }
    },
    "antigravity": {
      "environment": {
        "AGY_LLM_GATEWAY_PROXY_URL": "http://127.0.0.1:18766",
        "AGY_LLM_GATEWAY_CA_CERT": "C:\\Users\\<you>\\AppData\\Local\\AntigravityH2KeepAlive\\certs\\ca_cert.pem",
        "AGY_CA_CERT": "C:\\Users\\<you>\\AppData\\Local\\AntigravityH2KeepAlive\\certs\\ca_cert.pem"
      }
    }
  }
}
```

> 只对通过 18766 的请求生效；如果保活代理未运行，指向 18766 的客户端会连不上。停止使用或卸载时请删除这些环境变量。

### 4. 让 Antigravity 桌面端走保活代理

原脚本保留 Antigravity 桌面端支持：直接运行 `Antigravity_H2_KeepAlive.cmd`（不带 `--no-launch`）会自动定位并启动/注入 Antigravity。首次可先运行：

```powershell
& "$dir\Antigravity_H2_KeepAlive.cmd" --help
& "$dir\Antigravity_H2_KeepAlive.cmd" --test
```

> 注意：原脚本的 `--restart` 会强制结束所有 `Antigravity.exe` 窗口，使用前先保存工作。

---

## 如何确认修复生效

在长任务运行期间查看 `keepalive-18766.log`。超过 120 秒的请求应该每隔约 20 秒出现类似：

```text
[H2] ♥ PING ACK https://generativelanguage.googleapis.com:443 (200ms, 活跃流=1)
```

修复前对应位置没有 `活跃流=1` 的 PING ACK，请求会在约 `[OK ] ... (120xxxms)` 后被 OpenCode 判为 `provider.invalid-output`；修复后长流可越过 120 秒继续存活。

### 诊断自己的代理链路

`diagnostics/probe_idle.js` 可以直接经 Clash 测试你的节点是否存在空闲/上行静默超时（不经过保活代理，不消耗模型额度）：

```powershell
node .\diagnostics\probe_idle.js --proxy-port 7897 --max-sec 160 --ping-sec 15
```

它会并行建立三条到 `generativelanguage.googleapis.com` 的连接：

1. HTTP/1.1 无保活
2. HTTP/2 无 PING
3. HTTP/2 每 15s PING

典型结果：第 1/2 条在节点的超时时间（例如约 120s）断开；第 3 条在有 PING ACK 时存活到 `--max-sec`。可用 `--host`、`--proxy-host`、`--proxy-port`、`--only h1|h2|h2ping` 调整。若你的节点超时更短（例如 30s），请把保活脚本的 `--ping` 调小（如 `--ping 10`）。

---

## 开机自启（可选）

```powershell
$dir = "$env:USERPROFILE\.t3\tools\antigravity-h2-keepalive"
New-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' `
  -Name 'AntigravityH2KeepAlive' `
  -Value "wscript.exe `"$dir\start_keepalive_hidden.vbs`"" `
  -PropertyType String -Force
```

取消自启：

```powershell
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'AntigravityH2KeepAlive' -ErrorAction SilentlyContinue
```

---

## 停止与卸载

```powershell
# 只停止 18766 上命令行属于 run_cmd_as_node.js 的保活进程
Get-NetTCPConnection -LocalPort 18766 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)"
  if ($p.CommandLine -match 'run_cmd_as_node\.js') { Stop-Process -Id $p.ProcessId -Force }
}
```

然后删除客户端环境变量（或 T3 Code 中的 provider `environment` 配置）以及（如设置过）上面的自启注册表项。本地 CA 目录 `%LOCALAPPDATA%\AntigravityH2KeepAlive\certs` 可一并删除。

---

## 限制与安全说明

- **只解决上行静默/连接空闲回收**：不解决 Google 侧 `service_unavailable`、429/配额、客户端自身超时、节点不支持 HTTP/2、TLS 握手失败等其他断流。
- **节点差异**：不同订阅节点/网关的超时阈值可能是 30s、120s 或其他值。默认 15s PING 阈值（实际约 20s 一次）适用于本次实测的 120s 链路；更短的链路请调小 `--ping`。
- **本地 MITM CA**：脚本首次运行会在 `%LOCALAPPDATA%\AntigravityH2KeepAlive\certs` 生成自己的 CA 与叶证书，仅监听 `127.0.0.1`，只对目标 Google AI 域名做 MITM；不自动写入系统信任库。请勿分享该 `certs` 目录（尤其 `ca_key.pem` / `leaf_key.pem`）。
- **脚本日志**：只记录 method、host、path 前 80 字符与状态，不记录 header/body/token。
- **macOS**：原社区有 macOS 移植（GitHub `ysjhkmj`），但**不包含本仓库的上行感知 PING 修复**，也未在本仓库测试；欢迎 PR。

---

## 致谢与许可

- 原始思路、Windows 单文件保活代理与诊断脚本来自 B 站 UP 主 **这可是bbt啊** 的视频 [BV1BjCMz1ESk](https://www.bilibili.com/video/BV1BjCMz1ESk/)；macOS 移植来自 GitHub 用户 [ysjhkmj](https://github.com/ysjhkmj)。
- 本仓库新增：上行方向感知 PING 修复、通用 Windows 启动/重启脚本、空闲链路诊断脚本，以及根因分析与验证文档。
- 本仓库原创部分采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（source-available，非 OSI 开源定义；许可证文本来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)）；原社区基础脚本的署名与许可说明见 [NOTICE.md](NOTICE.md)。
