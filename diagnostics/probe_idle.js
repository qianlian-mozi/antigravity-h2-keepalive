#!/usr/bin/env node
// Idle-connection probe through an HTTP proxy (e.g. Clash mixed-port).
// It opens three parallel connections to a target host and sends GET /:
//   1) HTTP/1.1 without keepalive
//   2) HTTP/2 without PING
//   3) HTTP/2 with periodic PING
// Useful to measure a proxy node's connection-idle / upstream-silence timeout.
//
// Usage:
//   node probe_idle.js [--proxy-host 127.0.0.1] [--proxy-port 7897]
//                      [--host generativelanguage.googleapis.com]
//                      [--max-sec 160] [--ping-sec 15]
//                      [--only all|h1|h2|h2ping]
"use strict";

const tls = require("node:tls");
const net = require("node:net");
const http2 = require("node:http2");

function parseArgs(argv) {
  const opts = {
    proxyHost: "127.0.0.1",
    proxyPort: 7897,
    host: "generativelanguage.googleapis.com",
    maxSec: 160,
    pingSec: 15,
    only: "all",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--proxy-host" && argv[i + 1]) opts.proxyHost = argv[++i];
    else if (a === "--proxy-port" && argv[i + 1]) opts.proxyPort = Number(argv[++i]);
    else if (a === "--host" && argv[i + 1]) opts.host = argv[++i];
    else if (a === "--max-sec" && argv[i + 1]) opts.maxSec = Math.max(1, Number(argv[++i]));
    else if (a === "--ping-sec" && argv[i + 1]) opts.pingSec = Math.max(1, Number(argv[++i]));
    else if (a === "--only" && argv[i + 1]) opts.only = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node probe_idle.js [--proxy-host 127.0.0.1] [--proxy-port 7897] [--host generativelanguage.googleapis.com] [--max-sec 160] [--ping-sec 15] [--only all|h1|h2|h2ping]"
      );
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv);
const MAX = opts.maxSec * 1000;
const PING_MS = opts.pingSec * 1000;
const PROXY = { host: opts.proxyHost, port: opts.proxyPort };

function viaProxyConnect(host, port = 443) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: PROXY.host, port: PROXY.port });
    let b = "";
    const onData = (c) => {
      b += c.toString("latin1");
      if (b.includes("\r\n\r\n")) {
        s.off("data", onData);
        if (!/^HTTP\/1\.[01] 200/.test(b)) {
          s.destroy();
          reject(new Error("CONNECT " + b.split("\r\n")[0]));
        } else resolve(s);
      }
    };
    s.on("data", onData);
    s.on("error", reject);
    s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  });
}

async function h1(label, host) {
  const t0 = Date.now();
  try {
    const raw = await viaProxyConnect(host);
    const sock = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: raw, servername: host, ALPNProtocols: ["http/1.1"] });
      s.once("secureConnect", () => resolve(s));
      s.once("error", reject);
      setTimeout(() => reject(new Error("tls timeout")), 15000);
    });
    sock.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: probe/1.0\r\nConnection: keep-alive\r\n\r\n`);
    let tLast = Date.now();
    let bytes = 0;
    const first = await new Promise((resolve, reject) => {
      let buf = "";
      const to = setTimeout(() => reject(new Error("no response")), 20000);
      sock.on("data", (c) => {
        buf += c.toString("latin1");
        bytes += c.length;
        if (buf.includes("\r\n")) {
          clearTimeout(to);
          tLast = Date.now();
          resolve(buf.split("\r\n")[0]);
        }
      });
      sock.once("error", reject);
    });
    sock.removeAllListeners("data");
    let why = "ALIVE";
    sock.setTimeout(MAX);
    await new Promise((resolve) => {
      sock.on("data", (c) => {
        tLast = Date.now();
        bytes += c.length;
      });
      sock.once("end", () => {
        why = `EOF idle=${Date.now() - tLast}ms`;
        resolve();
      });
      sock.once("close", () => {
        if (why === "ALIVE") why = `CLOSE idle=${Date.now() - tLast}ms`;
        resolve();
      });
      sock.once("error", (e) => {
        why = `ERR(${e.code || e.message}) idle=${Date.now() - tLast}ms`;
        resolve();
      });
      sock.once("timeout", () => {
        why = `ALIVE after ${MAX}ms idle`;
        resolve();
      });
    });
    console.log(`${label.padEnd(30)} first="${first}" bytes=${bytes} total=${Date.now() - t0}ms -> ${why}`);
    sock.destroy();
  } catch (e) {
    console.log(`${label.padEnd(30)} FAIL ${Date.now() - t0}ms: ${e.message}`);
  }
}

async function h2(label, host, ping) {
  const t0 = Date.now();
  try {
    const raw = await viaProxyConnect(host);
    const tlsSock = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: raw, servername: host, ALPNProtocols: ["h2"] });
      s.once("secureConnect", () => resolve(s));
      s.once("error", reject);
      setTimeout(() => reject(new Error("tls timeout")), 15000);
    });
    const alpn = tlsSock.alpnProtocol;
    const session = http2.connect(`https://${host}:443`, { createConnection: () => tlsSock });
    let last = Date.now();
    let acks = 0;
    const why = await new Promise((resolve) => {
      let done = false;
      const fin = (w) => {
        if (!done) {
          done = true;
          resolve(w);
        }
      };
      session.on("error", (e) => fin(`ERR(${e.code || e.message}) idle=${Date.now() - last}ms`));
      session.on("close", () => fin(`CLOSE idle=${Date.now() - last}ms`));
      session.on("goaway", (code) => fin(`GOAWAY code=${code} idle=${Date.now() - last}ms`));
      const req = session.request({ ":method": "GET", ":path": "/", ":scheme": "https", ":authority": host });
      let first = 0;
      req.on("response", () => {
        first = Date.now() - t0;
      });
      req.on("data", () => {
        last = Date.now();
      });
      req.on("end", () => {
        last = Date.now();
        console.log(`  [${label}] alpn=${alpn} first=${first}ms response ended; now idle${ping ? ` with PING/${opts.pingSec}s` : ""}`);
      });
      req.on("error", (e) => fin(`REQ_ERR(${e.code || e.message})`));
      req.end();
      let iv = null;
      if (ping) {
        iv = setInterval(() => {
          if (done) {
            clearInterval(iv);
            return;
          }
          const ok = session.ping((err) => {
            if (!err) acks++;
            last = Date.now();
          });
          if (!ok) last = Date.now();
        }, PING_MS);
      }
      setTimeout(() => fin(`ALIVE after ${MAX}ms`), MAX);
      session.once("close", () => {
        if (iv) clearInterval(iv);
      });
    });
    console.log(`${label.padEnd(30)} alpn=${alpn} pingAcks=${acks} total=${Date.now() - t0}ms -> ${why} idle=${Date.now() - last}ms`);
    try {
      session.destroy();
    } catch {}
  } catch (e) {
    console.log(`${label.padEnd(30)} FAIL ${Date.now() - t0}ms: ${e.message}`);
  }
}

(async () => {
  const host = opts.host;
  console.log(`Probing ${host} via HTTP proxy ${PROXY.host}:${PROXY.port} (max ${opts.maxSec}s)`);
  const jobs = [];
  if (opts.only === "all" || opts.only === "h1") jobs.push(h1("H1.1 no keepalive", host));
  if (opts.only === "all" || opts.only === "h2") jobs.push(h2("H2 no ping", host, false));
  if (opts.only === "all" || opts.only === "h2ping") jobs.push(h2(`H2 ping every ${opts.pingSec}s`, host, true));
  if (jobs.length === 0) {
    console.error("Unknown --only value:", opts.only);
    process.exit(2);
  }
  await Promise.all(jobs);
  process.exit(0);
})();
