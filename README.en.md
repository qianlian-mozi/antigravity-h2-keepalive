# Antigravity / OpenCode H2 Keepalive Proxy

> Fixes Antigravity long-thinking `EOF` disconnects and the ~120-second cutoff of long streaming requests in OpenCode / T3 Code with Gemini (`google-ai-plan/gemini-4-neon`), which otherwise fails with `provider.invalid-output: The provider response ended unexpectedly.` / `incomplete-stream`.

[中文 README](README.md) · [Root cause & verification](docs/root-cause-120s.md) · [Attribution / NOTICE](NOTICE.md) · [MITNC-1.0 License](LICENSE)

---

## What this solves

When using OpenCode / T3 Code with `google-ai-plan/gemini-4-neon` for long reviews or long reasoning tasks, requests are often cut off after about **120 seconds**:

```text
provider.invalid-output: The provider response ended unexpectedly.
```

Retries repeat the same failure, and Neon sub-agent tasks eventually fail. The request itself returns HTTP 200 with an SSE stream, but the stream ends before `interaction.completed`. Some long requests (>120s) do succeed, making it look intermittent.

**Root cause**: The proxy path (`Clash Verge -> subscription node`) enforces a ~120-second timeout on **silence in the client-to-upstream direction**. During a long streaming response, downstream SSE data keeps arriving, but after the POST body is sent there is no upstream application data. The original community keepalive script scheduled HTTP/2 PINGs based on *any* connection activity (`lastActivityMs`), which downstream SSE data kept refreshing, so PINGs were suppressed during long streams. About 120s later the proxy node closed the connection.

**Fix**: Schedule PINGs based on **upstream-direction idle time** (`lastUpstreamMs`). During a long stream, an HTTP/2 PING is sent roughly every 20 seconds, keeping the upstream direction alive so the path no longer cuts the connection at ~120s.

See [docs/root-cause-120s.md](docs/root-cause-120s.md) for the full investigation, event-level traces, control experiments, and limitations (Chinese).

---

## Verified results

Environment: Windows 11, Node.js v26.14.0, Clash Verge mixed-port `127.0.0.1:7897`, OpenCode CLI 2.6.6, `google-ai-plan/gemini-4-neon#high` (2026-12-22).

| Run | Stream duration | PING observation | Result |
|---|---|---|---|
| Original script (multiple long-stream runs) | 120.239–121.779s | No `活跃流=1` PING ACK during the stream | Cut at ~120s |
| Control: unrelated Wikimedia EventStreams directly through Clash | 121.112s | — | Also cut (`missing close_notify`), confirming a path-level issue |
| Patched copy (`lastUpstreamMs`) | **139.89s** | 7 × `♥ PING ACK ... (活跃流=1)`, about every 20s | Survived past 120s without being cut |

> In the verification run, the harness stopped the CLI after confirming the stream had stayed alive past 120s with active PING ACKs (~140s total), so natural completion was not awaited. The patch was then deployed to the live `127.0.0.1:18766` proxy and smoke-tested.

---

## How it works

```text
OpenCode / T3 Code / Antigravity
        │  HTTPS (local CA, injected only into target processes)
        ▼
127.0.0.1:18766  local keepalive proxy
  - MITM only 3 Google AI hosts; everything else is plain TCP passthrough
  - Upgrades upstream to HTTP/2 (ALPN h2) through Clash
  - Sends HTTP/2 PING when the upstream direction has been silent for pingMs
        │
        ▼
Clash / proxy node (auto-detected 127.0.0.1:7897) ──► Google AI endpoints
```

Compared with the original community script ([Bilibili BV1BjCMz1ESk](https://www.bilibili.com/video/BV1BjCMz1ESk/)), the only behavioral change is the PING schedule:

```js
// Original: downstream SSE data refreshed lastActivityMs, starving PINGs during long streams
const idleFor = now - entry.lastActivityMs;
if (idleFor >= opts.pingMs && !entry.pingInFlight) { ... }

// Fixed: trigger PING by upstream-direction idle time only
const upstreamIdleFor = now - entry.lastUpstreamMs;
if (upstreamIdleFor >= opts.pingMs && !entry.pingInFlight) { ... }
```

`lastUpstreamMs` is refreshed only by upstream activity: session `connect`, new stream creation (request headers), request body `data` / `end`, and PING ACK.

Existing behavior is preserved: local CA auto-generated under `%LOCALAPPDATA%\AntigravityH2KeepAlive\certs` (not installed into the system trust store), listens on `127.0.0.1` only, MITMs only the listed Google AI hosts, 10s PING timeout, 10-minute idle session release, plain TCP passthrough for other hosts.

---

## Repository layout

```text
antigravity-h2-keepalive/
├─ keepalive/
│  ├─ Antigravity_H2_KeepAlive.cmd   # patched single-file keepalive proxy (embedded JS)
│  ├─ run_cmd_as_node.js             # runs the embedded JS with Node
│  ├─ start_keepalive_18766.cmd      # foreground start on port 18766 with logging
│  ├─ start_keepalive_hidden.vbs     # hidden launcher (for autostart)
│  ├─ restart_keepalive_18766.ps1    # safe restart (stops only the keepalive listener)
│  └─ restart_keepalive_18766.cmd    # double-click restart entry
├─ diagnostics/
│  └─ probe_idle.js                  # measure your proxy path's idle/upstream-silence timeout
├─ docs/
│  └─ root-cause-120s.md             # root-cause analysis and verification report
├─ README.md / README.en.md
├─ NOTICE.md                         # original community attribution / licensing note
└─ LICENSE                           # MITNC-1.0 (MIT + NO CLAUDE)
```

---

## Quick start (Windows)

### Requirements

- Windows 10/11
- [Node.js](https://nodejs.org/) (tested with v26.14.0; the original script can also fall back to Antigravity's bundled Electron Node)
- A local HTTP proxy such as Clash Verge (default mixed-port `127.0.0.1:7897`). For another port, pass `--upstream http://127.0.0.1:<port>`.

### 1. Start the keepalive proxy

```powershell
git clone https://github.com/qianlian-mozi/antigravity-h2-keepalive.git
cd antigravity-h2-keepalive
```

You can run it from the repository's `keepalive` directory, or copy it to a fixed directory such as `%USERPROFILE%\.t3\tools\antigravity-h2-keepalive`:

```powershell
$dir = "$env:USERPROFILE\.t3\tools\antigravity-h2-keepalive"
New-Item -ItemType Directory -Force $dir | Out-Null
Copy-Item .\keepalive\* $dir -Force

# Foreground start (first run generates a local CA under %LOCALAPPDATA%\AntigravityH2KeepAlive\certs)
& "$dir\start_keepalive_18766.cmd"

# Or hidden background start / safe restart:
wscript.exe "$dir\start_keepalive_hidden.vbs"
powershell -NoProfile -ExecutionPolicy Bypass -File "$dir\restart_keepalive_18766.ps1"
```

> Note: `restart_keepalive_18766.ps1` launches the proxy via WMI (`Win32_Process.Create`), so the new process is parented by `WmiPrvSE` rather than the caller's process tree. If you trigger a restart from inside an IDE/agent session (e.g. T3 Code), closing or archiving that session later (which cleans up its process tree) will no longer kill the keepalive proxy. If WMI is restricted (permission error), fall back to `wscript.exe "$dir\start_keepalive_hidden.vbs"` or run `start_keepalive_18766.cmd` in the foreground.

If your proxy is not on `127.0.0.1:7897`:

```powershell
& "$dir\start_keepalive_18766.cmd" --upstream http://127.0.0.1:7890
# or directly:
& "$dir\Antigravity_H2_KeepAlive.cmd" --no-launch --port 18766 --upstream http://127.0.0.1:7890
```

Check `keepalive-18766.log` for:

```text
[HH:MM:SS.mmm] 本地保活代理已监听 http://127.0.0.1:18766
```

The local CA certificate is generated at:

```text
%LOCALAPPDATA%\AntigravityH2KeepAlive\certs\ca_cert.pem
```

### 2. Route OpenCode through the proxy

PowerShell example (current process only; does not change system proxy):

```powershell
$ca = "$env:LOCALAPPDATA\AntigravityH2KeepAlive\certs\ca_cert.pem"
$env:HTTPS_PROXY = "http://127.0.0.1:18766"
$env:HTTP_PROXY  = "http://127.0.0.1:18766"
$env:NO_PROXY    = "127.0.0.1,localhost,::1"   # add LAN hosts/IPs if needed
$env:NODE_EXTRA_CA_CERTS = $ca
$env:SSL_CERT_FILE = $ca
$env:NODE_USE_ENV_PROXY = "1"

opencode run --standalone --agent build -m google-ai-plan/gemini-4-neon#high "your long prompt"
```

### 3. Route T3 Code through the proxy (optional)

Configure provider-level environment variables in T3 Code's `settings.json` (field names depend on your T3 version; replace `<you>` with your Windows user name):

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

> Only requests sent through port 18766 use the proxy. If the keepalive proxy is not running, clients configured to use 18766 will fail to connect; remove these variables when you stop using it.

### 4. Antigravity desktop

The original script still supports launching/injecting the Antigravity desktop app. Run `Antigravity_H2_KeepAlive.cmd` without `--no-launch`. You can check options first:

```powershell
& "$dir\Antigravity_H2_KeepAlive.cmd" --help
& "$dir\Antigravity_H2_KeepAlive.cmd" --test
```

> Note: the original script's `--restart` force-closes all `Antigravity.exe` windows. Save your work first.

---

## Verifying the fix

During a long request, `keepalive-18766.log` should show a line like this about every 20 seconds:

```text
[H2] ♥ PING ACK https://generativelanguage.googleapis.com:443 (200ms, 活跃流=1)
```

Before the fix, there were no `活跃流=1` PING ACKs during long streams, and OpenCode reported `provider.invalid-output` after an `[OK ] ... (120xxxms)` request. After the fix, long streams stay alive past 120 seconds.

### Diagnose your own proxy path

`diagnostics/probe_idle.js` probes your Clash path directly (without the keepalive proxy and without spending model quota):

```powershell
node .\diagnostics\probe_idle.js --proxy-port 7897 --max-sec 160 --ping-sec 15
```

It opens three parallel connections to `generativelanguage.googleapis.com`:

1. HTTP/1.1 without keepalive
2. HTTP/2 without PING
3. HTTP/2 with PING every 15s

Typically connections 1 and 2 are cut at your node's idle timeout (e.g. ~120s), while connection 3 stays alive with PING ACKs until `--max-sec`. Options: `--host`, `--proxy-host`, `--proxy-port`, `--only h1|h2|h2ping`. If your node's timeout is shorter (e.g. 30s), lower the keepalive script's `--ping` (e.g. `--ping 10`).

---

## Autostart (optional)

```powershell
$dir = "$env:USERPROFILE\.t3\tools\antigravity-h2-keepalive"
New-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' `
  -Name 'AntigravityH2KeepAlive' `
  -Value "wscript.exe `"$dir\start_keepalive_hidden.vbs`"" `
  -PropertyType String -Force
```

Remove with:

```powershell
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'AntigravityH2KeepAlive' -ErrorAction SilentlyContinue
```

---

## Stop / uninstall

```powershell
# Stop only the keepalive process listening on 18766 whose command line uses run_cmd_as_node.js
Get-NetTCPConnection -LocalPort 18766 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)"
  if ($p.CommandLine -match 'run_cmd_as_node\.js') { Stop-Process -Id $p.ProcessId -Force }
}
```

Then remove client environment variables (or T3 Code provider `environment` entries), the autostart registry value if created, and optionally `%LOCALAPPDATA%\AntigravityH2KeepAlive\certs`.

---

## Limitations & security notes

- **Scope**: fixes upstream-silence / connection-idle cutoffs only. It does not fix Google-side `service_unavailable`, 429/quota, client-side timeouts, nodes that block HTTP/2, TLS handshake failures, etc.
- **Node differences**: different proxy nodes/gateways may use 30s, 120s, or other timeouts. The default 15s PING threshold (~20s actual interval) was validated on a ~120s path; lower `--ping` for shorter timeouts.
- **Local MITM CA**: generated on first run under `%LOCALAPPDATA%\AntigravityH2KeepAlive\certs`, listens on `127.0.0.1` only, MITMs only the configured Google AI hosts, and is not added to the system trust store. Do not share the `certs` directory (especially `ca_key.pem` / `leaf_key.pem`).
- **Logging**: only logs method, host, first 80 chars of path, and status; no headers, bodies, or tokens.
- **macOS**: the community macOS port (GitHub `ysjhkmj`) does **not** include this upstream-aware PING fix and has not been tested by this repository; PRs welcome.

---

## Credits & license

- Original concept, Windows single-file keepalive proxy, and diagnostic script: Bilibili creator **这可是bbt啊**, video [BV1BjCMz1ESk](https://www.bilibili.com/video/BV1BjCMz1ESk/); macOS port: GitHub user [ysjhkmj](https://github.com/ysjhkmj).
- Added in this repository: upstream-aware PING fix, generic Windows wrapper/restart scripts, idle-path diagnostic probe, root-cause analysis, and documentation.
- Original contributions in this repository are licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (source-available, not OSI Open Source; license text from [the-shop/mitnc](https://github.com/the-shop/mitnc)). See [NOTICE.md](NOTICE.md) for attribution and the licensing note about the upstream base script.
