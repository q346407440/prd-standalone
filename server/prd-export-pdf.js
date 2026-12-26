import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const DEFAULT_READY_TIMEOUT_MS = 60_000;
const CHROME_BOOT_TIMEOUT_MS = 20_000;

function resolveChromePath() {
  const fromEnv = String(process.env.CHROME_PATH || process.env.GOOGLE_CHROME_BIN || '').trim();
  const candidates = [
    fromEnv,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('未找到本机 Chrome / Chromium，请安装 Chrome 或设置环境变量 CHROME_PATH');
}

async function waitForJson(url, timeoutMs = CHROME_BOOT_TIMEOUT_MS) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(120);
  }
  throw new Error(`Chrome DevTools 未就绪：${lastError?.message || lastError || 'timeout'}`);
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ''));
      } catch {
        return;
      }
      if (msg?.id == null || !this.pending.has(msg.id)) return;
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        return;
      }
      resolve(msg.result);
    });
  }

  ready() {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error('CDP WebSocket 连接失败'));
      };
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onError);
      };
      this.ws.addEventListener('open', onOpen);
      this.ws.addEventListener('error', onError);
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function openTarget(port, pageUrl) {
  const encoded = encodeURIComponent(pageUrl);
  const endpoints = [
    { method: 'PUT', url: `http://127.0.0.1:${port}/json/new?${encoded}` },
    { method: 'GET', url: `http://127.0.0.1:${port}/json/new?${encoded}` },
  ];
  let lastError = null;
  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint.url, { method: endpoint.method });
      if (!res.ok) {
        lastError = new Error(`json/new HTTP ${res.status}`);
        continue;
      }
      const tab = await res.json();
      if (tab?.webSocketDebuggerUrl) return tab;
      lastError = new Error('json/new 未返回 webSocketDebuggerUrl');
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`无法打开导出页：${lastError?.message || lastError}`);
}

function rmUserDataDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * 用本机 Chrome headless 打开 PRD 打印页（?pdf=1），等待 data-prd-pdf-ready=1 后 printToPDF。
 * @returns {Promise<Buffer>}
 */
export async function renderPrdPageToPdf({
  pageUrl,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
} = {}) {
  if (!pageUrl) throw new Error('pageUrl required');

  const chromePath = resolveChromePath();
  const port = 9300 + Math.floor(Math.random() * 600);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prd-pdf-'));
  const chrome = spawn(chromePath, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${userDataDir}`,
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    'about:blank',
  ], {
    stdio: 'ignore',
  });

  let session = null;
  try {
    await waitForJson(`http://127.0.0.1:${port}/json/version`);
    const tab = await openTarget(port, pageUrl);
    session = new CdpSession(tab.webSocketDebuggerUrl);
    await session.ready();
    await session.send('Page.enable');
    await session.send('Runtime.enable');

    const ready = await session.send('Runtime.evaluate', {
      expression: `(() => new Promise((resolve) => {
        const started = Date.now();
        const tick = () => {
          if (document.documentElement?.dataset?.prdPdfReady === '1') {
            resolve({ ok: true });
            return;
          }
          if (Date.now() - started > ${Math.max(1000, readyTimeoutMs - 2000)}) {
            resolve({
              ok: false,
              ready: document.documentElement?.dataset?.prdPdfReady || '',
              title: document.title || '',
            });
            return;
          }
          setTimeout(tick, 200);
        };
        tick();
      }))()`,
      awaitPromise: true,
      returnByValue: true,
    });

    const readyValue = ready?.result?.value;
    if (!readyValue?.ok) {
      throw new Error(
        `等待 PDF 页面就绪超时（prdPdfReady=${readyValue?.ready || 'missing'}，title=${readyValue?.title || ''}）`,
      );
    }

    // 再给布局/字体一帧稳定时间
    await delay(250);

    const printed = await session.send('Page.printToPDF', {
      printBackground: true,
      preferCSSPageSize: false,
      paperWidth: 8.27,
      paperHeight: 11.69,
      marginTop: 0.45,
      marginBottom: 0.45,
      marginLeft: 0.4,
      marginRight: 0.4,
    });

    if (!printed?.data) throw new Error('Page.printToPDF 未返回数据');
    return Buffer.from(printed.data, 'base64');
  } finally {
    try {
      session?.close();
    } catch {
      /* ignore */
    }
    try {
      chrome.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    rmUserDataDir(userDataDir);
  }
}
