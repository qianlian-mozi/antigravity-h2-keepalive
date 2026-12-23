# Attribution & Third-Party Notice

This repository builds on the community project **Antigravity HTTP/2 心跳保活代理**:

- **Original idea, Windows single-file proxy (`Antigravity_H2_KeepAlive.cmd`) and diagnostic script**: Bilibili creator **这可是bbt啊**, video [BV1BjCMz1ESk](https://www.bilibili.com/video/BV1BjCMz1ESk/) (published 2026-12-06). The original Windows archive (`antigravity.zip`) contained only the `.cmd` and `.py` files and no explicit license file.
- **macOS port**: GitHub user [ysjhkmj](https://github.com/ysjhkmj).

## What this repository adds

- An **upstream-direction-aware HTTP/2 PING scheduling fix** in `keepalive/Antigravity_H2_KeepAlive.cmd` (`lastUpstreamMs`), which prevents ~120s upstream-silence disconnects during long streaming responses (e.g., OpenCode / T3 Code + `google-ai-plan/gemini-4-neon`).
- Generic Windows wrapper/restart scripts and a standalone idle-timeout diagnostic probe (`diagnostics/probe_idle.js`).
- Root-cause analysis and verification documentation (`docs/root-cause-120s.md`, `README.md`, `README.en.md`).

## Licensing note

The MIT + NO CLAUDE License (MITNC-1.0) in `LICENSE` applies to the original contributions in this repository (the fix, wrapper scripts, diagnostics, and documentation). `LICENSE` uses the MITNC-1.0 text from [the-shop/mitnc](https://github.com/the-shop/mitnc) (Copyright (c) 2026 The Shop), with the copyright holder line replaced by the repository owner. MITNC-1.0 is a source-available license, not OSI Open Source. The upstream base script in `keepalive/Antigravity_H2_KeepAlive.cmd` is a modified version of the original community script and remains the work of its original author. If you are the original author and would like different attribution or licensing, please open an issue.
