import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseListPrefix } from './src/features/prd/editor/prd-list-utils.js';
import {
  expandParagraphBlocksOnBlankLines,
  normalizeLegacyBlocks,
} from './src/features/prd/editor/prd-block-operations.js';
import { parsePrd } from './src/features/prd/editor/prd-parser.js';
import { serializePrd } from './src/features/prd/editor/prd-writer.js';
import {
  getNextDocSlug,
  mdFileToAnnotationsPath,
  mdFileToMetaPath,
  writeActiveDocSlug,
} from './server/prd-doc-handlers.js';
import { toSafeDocBaseName } from './shared/prd-filename-sanitize.js';
import { genId } from './src/features/prd/editor/prd-utils.js';

const FEISHU_AUTH_STATUS_API = '/__prd__/feishu/auth/status';
const FEISHU_AUTH_START_API = '/__prd__/feishu/auth/start';
const FEISHU_AUTH_CALLBACK_API = '/__prd__/feishu/auth/callback';
const FEISHU_AUTH_LOGOUT_API = '/__prd__/feishu/auth/logout';
const FEISHU_SYNC_START_API = '/__prd__/feishu/sync/start';
const FEISHU_SYNC_JOB_API_PREFIX = '/__prd__/feishu/sync/jobs/';
const FEISHU_PULL_START_API = '/__prd__/feishu/pull/start';
const FEISHU_PULL_JOB_API_PREFIX = '/__prd__/feishu/pull/jobs/';

const FEISHU_AUTHORIZE_URL = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';
const FEISHU_TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token';
const FEISHU_USER_INFO_URL = 'https://open.feishu.cn/open-apis/authen/v1/user_info';
const FEISHU_DOCX_BASE_URL = 'https://open.feishu.cn/open-apis/docx/v1';
const FEISHU_WIKI_BASE_URL = 'https://open.feishu.cn/open-apis/wiki/v2';
const FEISHU_BOARD_BASE_URL = 'https://open.feishu.cn/open-apis/board/v1';
const FEISHU_DRIVE_UPLOAD_URL = 'https://open.feishu.cn/open-apis/drive/v1/medias/upload_all';
const FEISHU_DRIVE_BATCH_TMP_DOWNLOAD_URL = 'https://open.feishu.cn/open-apis/drive/v1/medias/batch_get_tmp_download_url';

const FEISHU_OAUTH_SCOPES = [
  'offline_access',
  'contact:user.base:readonly',
  'docx:document',
  'wiki:wiki:readonly',
  'board:whiteboard:node:create',
  'board:whiteboard:node:read',
  'docs:document.media:upload',
  // 从飞书拉取文档时下载正文/表格内的图片（batch_get_tmp_download_url 需要 users 身份的该权限）
  'docs:document.media:download',
];

const BLOCK_TYPE_PAGE = 1;
const BLOCK_TYPE_TEXT = 2;
const BLOCK_TYPE_BULLET = 12;
const BLOCK_TYPE_ORDERED = 13;
const BLOCK_TYPE_CODE = 14;
const BLOCK_TYPE_QUOTE = 15;
const BLOCK_TYPE_BITABLE = 18;
const BLOCK_TYPE_CALLOUT = 19;
const BLOCK_TYPE_DIAGRAM = 21;
const BLOCK_TYPE_DIVIDER = 22;
const BLOCK_TYPE_FILE = 23;
const BLOCK_TYPE_GRID = 24;
const BLOCK_TYPE_GRID_COLUMN = 25;
const BLOCK_TYPE_IMAGE = 27;
const BLOCK_TYPE_TABLE = 31;
const BLOCK_TYPE_TABLE_CELL = 32;
const BLOCK_TYPE_BOARD = 43;

const IMAGE_WIDTH_DEFAULT = 560;
const TABLE_PAGE_WIDTH_WIDER = 1020;
const BOARD_WIDTH_DEFAULT = 760;
const BOARD_HEIGHT_DEFAULT = 420;
const BOARD_HEIGHT_MINDMAP = 520;
const EMPTY_TEXT_PLACEHOLDER = ' ';

/**
 * 飞书 text_run.link.url 会校验 URI；Markdown 里若已是「整段百分号编码」的 href，
 * 再套一层 encodeURI 会把 `%` 编成 `%25`（双重编码），易触发 1770006 schema mismatch。
 * 做法：有界地 decodeURIComponent 直到稳定，再 encodeURI。
 */
function normalizeMarkdownLinkUrlForFeishu(rawUrl) {
  let s = String(rawUrl ?? '').trim();
  if (!s) return '';
  for (let round = 0; round < 12; round += 1) {
    try {
      const next = decodeURIComponent(s);
      if (next === s) break;
      s = next;
    } catch {
      break;
    }
  }
  try {
    return encodeURI(s);
  } catch {
    try {
      return encodeURI(String(rawUrl ?? '').trim());
    } catch {
      return '';
    }
  }
}

const MAX_LINEAR_BLOCKS_PER_REQUEST = 50;
// 飞书 docx「创建块」创建 TABLE 时，row_size / column_size 均不得超过 9，否则返回 1770001 invalid param
const FEISHU_TABLE_CREATE_MAX_DIM = 9;
const JOB_TTL_MS = 1000 * 60 * 60 * 6;
const AUTH_STATE_TTL_MS = 1000 * 60 * 10;
const ACCESS_TOKEN_SKEW_MS = 1000 * 60;

function nowIso() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRateLimiter(ratePerSecond) {
  let tail = Promise.resolve();
  let nextSlotAt = 0;
  const intervalMs = Math.ceil(1000 / ratePerSecond);

  return function schedule(task) {
    const runner = async () => {
      const now = Date.now();
      const waitMs = Math.max(0, nextSlotAt - now);
      nextSlotAt = Math.max(nextSlotAt, now) + intervalMs;
      if (waitMs > 0) await sleep(waitMs);
      return task();
    };
    const result = tail.then(runner, runner);
    tail = result.catch(() => {});
    return result;
  };
}

function createServerState({ rootDir, publicDir, afterPullComplete }) {
  const localDir = path.join(rootDir, '.local');
  return {
    rootDir,
    publicDir,
    pagesDir: path.join(rootDir, 'pages'),
    activeDocFile: path.join(rootDir, 'pages', '.active-doc.json'),
    afterPullComplete: typeof afterPullComplete === 'function' ? afterPullComplete : null,
    // 当前正在执行的同步任务对应的 doc slug（用于把 ./assets/X 解析到 pages/<slug>/assets/X）。
    // 单用户 dev 工具，不考虑多 job 并发跨 slug 抢占 state 的极端场景。
    currentSyncSlug: '',
    localDir,
    authFilePath: path.join(localDir, 'feishu-auth.json'),
    imageCacheFilePath: path.join(localDir, 'feishu-image-cache.json'),
    pendingAuthStates: new Map(),
    jobs: new Map(),
    docxLimiter: createRateLimiter(3),
    boardLimiter: createRateLimiter(5),
    uploadLimiter: createRateLimiter(5),
  };
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJsonFile(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath, value) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function removeFileIfExists(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    return;
  }
}

function buildFeishuConfig() {
  const appId = process.env.FEISHU_APP_ID || '';
  const appSecret = process.env.FEISHU_APP_SECRET || '';
  const baseUrl = (process.env.FEISHU_BASE_URL || 'http://127.0.0.1:6001').replace(/\/+$/, '');
  const redirectUri = process.env.FEISHU_REDIRECT_URI || `${baseUrl}${FEISHU_AUTH_CALLBACK_API}`;
  return {
    appId,
    appSecret,
    baseUrl,
    redirectUri,
    scopes: FEISHU_OAUTH_SCOPES,
    configured: Boolean(appId && appSecret && redirectUri),
  };
}

function loadStoredAuth(state) {
  return readJsonFile(state.authFilePath, null);
}

function saveStoredAuth(state, auth) {
  writeJsonFile(state.authFilePath, auth);
}

function clearStoredAuth(state) {
  removeFileIfExists(state.authFilePath);
}

function buildAuthStatusPayload(config, auth) {
  return {
    configured: config.configured,
    redirectUri: config.redirectUri,
    requiredEnv: ['FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_BASE_URL'],
    scope: config.scopes,
    authenticated: Boolean(auth?.accessToken),
    user: auth?.user || null,
    tokenInfo: auth
      ? {
          expiresAt: auth.expiresAt || null,
          refreshExpiresAt: auth.refreshExpiresAt || null,
          scope: auth.scope || [],
        }
      : null,
  };
}

function cleanupPendingStates(state) {
  const now = Date.now();
  for (const [key, createdAt] of state.pendingAuthStates.entries()) {
    if (now - createdAt > AUTH_STATE_TTL_MS) state.pendingAuthStates.delete(key);
  }
}

function cleanupJobs(state) {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [jobId, job] of state.jobs.entries()) {
    if (new Date(job.updatedAt).getTime() < cutoff) state.jobs.delete(jobId);
  }
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function redirect(res, location) {
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.end();
}

function decodePathname(url) {
  return decodeURIComponent(String(url || '').split('?')[0]);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function requestFeishuJson(url, options = {}, { retries = 3, retryDelayMs = 500 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const response = await fetch(url, options);
      const text = await response.text();
      const payload = text ? JSON.parse(text) : {};
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const error = new Error(payload?.msg || payload?.message || `HTTP ${response.status}`);
        error.status = response.status;
        error.payload = payload;
        if (retryable && attempt < retries - 1) {
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        throw error;
      }
      if (payload && typeof payload.code === 'number' && payload.code !== 0) {
        const retryable = payload.code === 99991400 || payload.code === 1254290;
        const error = new Error(payload.msg || `Feishu error ${payload.code}`);
        error.code = payload.code;
        error.payload = payload;
        if (retryable && attempt < retries - 1) {
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        console.error('[feishu-api-error]', url, 'code:', payload.code, 'msg:', payload.msg, JSON.stringify(payload).slice(0, 800));
        // 把详细错误写到日志文件，便于调试
        try {
          const logEntry = `${nowIso()} [feishu-api-error] url=${url} code=${payload.code} msg=${payload.msg}\n${JSON.stringify(payload)}\n\n`;
          fs.appendFileSync(path.join(process.cwd(), '.local', 'feishu-error.log'), logEntry, 'utf-8');
        } catch { /* ignore log write errors */ }
        throw error;
      }
      return payload;
    } catch (error) {
      lastError = error;
      if (attempt < retries - 1) {
        await sleep(retryDelayMs * (attempt + 1));
        continue;
      }
    }
  }
  throw lastError || new Error('飞书请求失败');
}

async function requestFeishuForm(url, form, accessToken, { retries = 3, retryDelayMs = 500 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: form,
      });
      const text = await response.text();
      const payload = text ? JSON.parse(text) : {};
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const error = new Error(payload?.msg || payload?.message || `HTTP ${response.status}`);
        error.status = response.status;
        error.payload = payload;
        if (retryable && attempt < retries - 1) {
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        throw error;
      }
      if (payload && typeof payload.code === 'number' && payload.code !== 0) {
        const retryable = payload.code === 99991400 || payload.code === 1254290;
        const error = new Error(payload.msg || `Feishu error ${payload.code}`);
        error.code = payload.code;
        error.payload = payload;
        if (retryable && attempt < retries - 1) {
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        throw error;
      }
      return payload;
    } catch (error) {
      lastError = error;
      if (attempt < retries - 1) {
        await sleep(retryDelayMs * (attempt + 1));
        continue;
      }
    }
  }
  throw lastError || new Error('飞书上传失败');
}

async function exchangeOAuthToken(config, body) {
  return requestFeishuJson(FEISHU_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
}

async function fetchFeishuUserInfo(accessToken) {
  try {
    const payload = await requestFeishuJson(FEISHU_USER_INFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = payload.data || {};
    return {
      openId: data.open_id || '',
      unionId: data.union_id || '',
      userId: data.user_id || '',
      name: data.name || data.en_name || '飞书用户',
      avatarUrl: data.avatar_url || '',
      email: data.email || '',
    };
  } catch {
    return null;
  }
}

function toIsoFromNowSeconds(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(Date.now() + seconds * 1000).toISOString();
}

async function persistTokenGrant(state, config, tokenPayload) {
  // authen/v2/oauth/token 响应字段直接在顶层，无 .data 包裹
  const data = tokenPayload.data ?? tokenPayload;
  const accessToken = data.access_token;
  if (!accessToken) throw new Error('授权返回中缺少 access_token');
  const user = await fetchFeishuUserInfo(accessToken);
  const auth = {
    accessToken,
    refreshToken: data.refresh_token || '',
    expiresAt: toIsoFromNowSeconds(data.expires_in),
    refreshExpiresAt: toIsoFromNowSeconds(data.refresh_token_expires_in),
    scope: String(data.scope || '').split(/\s+/).filter(Boolean),
    tokenType: data.token_type || 'Bearer',
    user,
    updatedAt: nowIso(),
    appId: config.appId,
  };
  saveStoredAuth(state, auth);
  return auth;
}

async function ensureValidAccessToken(state, config) {
  if (!config.configured) throw new Error('飞书环境变量未配置');
  const auth = loadStoredAuth(state);
  if (!auth?.accessToken) throw new Error('请先完成飞书授权');
  if (auth.expiresAt) {
    const expiresAtMs = new Date(auth.expiresAt).getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs - ACCESS_TOKEN_SKEW_MS > Date.now()) {
      return auth;
    }
  }
  if (!auth.refreshToken) throw new Error('飞书授权已过期，请重新授权');
  const tokenPayload = await exchangeOAuthToken(config, {
    grant_type: 'refresh_token',
    client_id: config.appId,
    client_secret: config.appSecret,
    refresh_token: auth.refreshToken,
  });
  return persistTokenGrant(state, config, tokenPayload);
}

function createJob(state, payload) {
  cleanupJobs(state);
  const job = {
    id: crypto.randomUUID(),
    status: 'queued',
    percent: 0,
    phase: 'queued',
    message: '等待开始',
    error: '',
    result: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    payload,
  };
  state.jobs.set(job.id, job);
  return job;
}

function updateJob(job, patch) {
  Object.assign(job, patch, { updatedAt: nowIso() });
}

function sanitizeFileName(name, fallback) {
  const cleaned = String(name || '')
    .trim()
    .replace(/[^\x20-\x7E]+/g, '-')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return cleaned || fallback;
}

function detectMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  return 'application/octet-stream';
}

/**
 * 把图片 src 解析为本地磁盘路径 buffer。支持三种 PRD 路径形式：
 *   - /prd/X.png                        → publicDir/prd/X.png（迁移期遗留）
 *   - /pages/<slug>/assets/X.png        → pagesDir/<slug>/assets/X.png（colocated）
 *   - ./assets/X.png（或 assets/X.png） → pagesDir/<currentSlug>/assets/X.png
 * 以及 data: / http(s): URL。
 */
function resolveLocalImageAbsolutePath(src, state) {
  // /pages/<slug>/assets/<file>
  const docMatch = src.match(/^\/pages\/(doc-\d+)\/assets\/([^/?#]+)$/);
  if (docMatch) {
    return path.join(state.pagesDir, docMatch[1], 'assets', docMatch[2]);
  }
  // ./assets/<file> 或 assets/<file>（相对路径，需要 currentSyncSlug 上下文）
  const relAssetMatch = src.match(/^\.?\/?assets\/([^/?#]+)$/);
  if (relAssetMatch) {
    if (!state.currentSyncSlug) {
      throw new Error(`无法解析相对图片路径（缺少 slug 上下文）：${src}`);
    }
    return path.join(state.pagesDir, state.currentSyncSlug, 'assets', relAssetMatch[1]);
  }
  // /prd/<file> 或其它 publicDir 下绝对路径（兼容旧路径）
  const relative = src.startsWith('/') ? src.slice(1) : src;
  return path.join(state.publicDir, relative);
}

async function resolveImageSourceBuffer(src, state) {
  if (!src) throw new Error('图片路径为空');
  if (/^data:/i.test(src)) {
    const match = src.match(/^data:([^;]+);base64,(.*)$/);
    if (!match) throw new Error('不支持的 data URL');
    return {
      buffer: Buffer.from(match[2], 'base64'),
      fileName: `image-${Date.now()}.png`,
      mimeType: match[1],
    };
  }
  if (/^https?:\/\//i.test(src)) {
    const response = await fetch(src);
    if (!response.ok) throw new Error(`下载远程图片失败：${response.status}`);
    const arrayBuffer = await response.arrayBuffer();
    const url = new URL(src);
    return {
      buffer: Buffer.from(arrayBuffer),
      fileName: sanitizeFileName(path.basename(url.pathname), `remote-${Date.now()}.png`),
      mimeType: response.headers.get('content-type') || 'application/octet-stream',
    };
  }
  const absolutePath = resolveLocalImageAbsolutePath(src, state);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`本地图片不存在：${src}`);
  }
  return {
    buffer: fs.readFileSync(absolutePath),
    fileName: sanitizeFileName(path.basename(absolutePath), `local-${Date.now()}.png`),
    mimeType: detectMimeType(absolutePath),
  };
}

/**
 * 从 PNG / JPEG / GIF buffer 读出像素宽高（用于按比例算 height）。
 * 飞书 PATCH replace_image：若不显式传 width，会取「素材的原始像素宽」当 px，导致小图被压成微缩正方形。
 */
function getImageDimensionsFromBuffer(buffer) {
  if (!buffer || buffer.length < 24) return null;
  // PNG: 8 字节签名 + IHDR (length=13, type, width@16, height@20)
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  // GIF: logical screen width/height @ 6/8 (LE)
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  // JPEG: 扫 SOF0~SOF3 (FF C0~C3)
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let i = 2;
    while (i < buffer.length - 8) {
      if (buffer[i] !== 0xff) { i += 1; continue; }
      const marker = buffer[i + 1];
      const size = buffer.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { width: buffer.readUInt16BE(i + 7), height: buffer.readUInt16BE(i + 5) };
      }
      i += 2 + size;
    }
  }
  return null;
}

// ─── 增量同步：签名 & diff ─────────────────────────────────────────────────

function blockSignature(block) {
  return crypto.createHash('md5')
    .update(`${block?.type || ''}:${JSON.stringify(block?.content ?? null)}`)
    .digest('hex');
}

function computeBlockSignatures(blocks) {
  return (blocks || []).map(blockSignature);
}

/**
 * 头尾匹配 diff：找出 oldSigs → newSigs 之间的差异区间。
 * 返回 { headMatch, tailMatch, oldRange: [start, end), newRange: [start, end) }
 * 如果 oldRange 长度为 0 且 newRange 长度为 0，则完全相同。
 */
function diffSignatures(oldSigs, newSigs) {
  let headMatch = 0;
  const minLen = Math.min(oldSigs.length, newSigs.length);
  while (headMatch < minLen && oldSigs[headMatch] === newSigs[headMatch]) {
    headMatch += 1;
  }
  let tailMatch = 0;
  while (
    tailMatch < minLen - headMatch
    && oldSigs[oldSigs.length - 1 - tailMatch] === newSigs[newSigs.length - 1 - tailMatch]
  ) {
    tailMatch += 1;
  }
  return {
    headMatch,
    tailMatch,
    oldStart: headMatch,
    oldEnd: oldSigs.length - tailMatch,
    newStart: headMatch,
    newEnd: newSigs.length - tailMatch,
  };
}

// ─── 增量同步：快照持久化 ──────────────────────────────────────────────────

/** 每篇飞书文档一份快照，来回切着同步也能只传改过的 */
function snapshotFilePath(state, documentId) {
  return path.join(state.localDir, 'feishu-sync-snapshots', `${encodeURIComponent(documentId)}.json`);
}

/** 只存最近一篇的单文件快照：对应的那篇还没有自己的快照时，从这里接着用 */
function lastSnapshotFilePath(state) {
  return path.join(state.localDir, 'feishu-sync-snapshot.json');
}

function normalizeSnapshotSourceIdentity(sourceSlug, sourceTitle) {
  return {
    sourceSlug: String(sourceSlug || '').trim(),
    sourceTitle: String(sourceTitle || '').trim(),
  };
}

function formatSnapshotSourceLabel(snapshotLike) {
  const source = normalizeSnapshotSourceIdentity(snapshotLike?.sourceSlug, snapshotLike?.sourceTitle);
  return source.sourceTitle || source.sourceSlug || '';
}

function isSameSnapshotSource(snapshot, sourceSlug, sourceTitle) {
  const current = normalizeSnapshotSourceIdentity(sourceSlug, sourceTitle);
  const saved = normalizeSnapshotSourceIdentity(snapshot?.sourceSlug, snapshot?.sourceTitle);
  if (!saved.sourceSlug && !saved.sourceTitle) return false;
  if (saved.sourceSlug && current.sourceSlug) return saved.sourceSlug === current.sourceSlug;
  if (saved.sourceTitle && current.sourceTitle) return saved.sourceTitle === current.sourceTitle;
  return false;
}

function loadSnapshot(state, documentId) {
  const data = readJsonFile(snapshotFilePath(state, documentId), null)
    || readJsonFile(lastSnapshotFilePath(state), null);
  if (!data || data.documentId !== documentId) return null;
  if (!Array.isArray(data.signatures) || !Array.isArray(data.feishuRootBlockIds)) return null;
  return data;
}

function saveSnapshot(state, snapshot) {
  writeJsonFile(snapshotFilePath(state, snapshot.documentId), snapshot);
}

/**
 * 回读飞书文档当前根子块 block_id 列表（合并分页）
 */
async function fetchRootBlockIds(state, accessToken, documentId) {
  const allIds = [];
  let pageToken = '';
  do {
    const data = await docxGetChildren(state, accessToken, documentId, documentId, pageToken);
    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      allIds.push(item.block_id);
    }
    pageToken = data.has_more ? (data.page_token || '') : '';
  } while (pageToken);
  return allIds;
}

/** 统计 PRD 中出现的图片引用次数（含表格内重复），用于同步进度加权 */
function countAllImageReferences(blocks) {
  let n = 0;
  for (const block of blocks || []) {
    if (block?.type === 'paragraph' && block?.content?.type === 'image' && block.content.src) {
      n += 1;
    }
    if (block?.type !== 'table') continue;
    for (const row of block?.content?.rows || []) {
      for (const cell of row || []) {
        for (const element of cell?.elements || []) {
          if (element?.type === 'image' && element.src) n += 1;
        }
      }
    }
  }
  return n;
}

/** 同步工作量单位：每个根层 block 计 1，每张图片再计 1（与写入时 upload 次数一致） */
function computeTotalWorkUnits(blocks) {
  const arr = blocks || [];
  return arr.length + countAllImageReferences(arr);
}

/**
 * 将 markdown inline 格式解析为飞书 text_run elements 数组。
 * 支持：**bold**、*italic*、~~strikethrough~~、`inline_code`、[link](url)
 */
function parseMarkdownToElements(markdown) {
  const text = String(markdown || '')
    .replace(/\r\n/g, '\n')
    .replace(/!\[[^\]]*]\([^)]+\)/g, '')
    .replace(/^>\s*/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return [{ text_run: { content: EMPTY_TEXT_PLACEHOLDER } }];

  const elements = [];
  // tokenize: **bold**, ~~strike~~, `code`, [text](url), *italic*, plain
  const pattern = /(\*\*(?:[^*]|\*(?!\*))+\*\*|~~[^~]+~~|`[^`]+`|\[[^\]]+]\([^)]+\)|\*(?:[^*])+\*)/g;
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    if (match.index > lastIndex) {
      elements.push({ text_run: { content: text.slice(lastIndex, match.index) } });
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      const inner = raw.slice(2, -2);
      if (inner) {
        elements.push({
          text_run: {
            content: inner,
            text_element_style: { bold: true },
          },
        });
      }
    } else if (raw.startsWith('~~') && raw.endsWith('~~')) {
      const inner = raw.slice(2, -2);
      if (inner) {
        elements.push({
          text_run: {
            content: inner,
            text_element_style: { strikethrough: true },
          },
        });
      }
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      const inner = raw.slice(1, -1);
      if (inner) {
        elements.push({
          text_run: {
            content: inner,
            text_element_style: { inline_code: true },
          },
        });
      }
    } else if (raw.startsWith('[')) {
      const linkMatch = raw.match(/^\[([^\]]+)]\(([^)]+)\)$/);
      if (linkMatch) {
        elements.push({
          text_run: {
            content: linkMatch[1],
            text_element_style: { link: { url: normalizeMarkdownLinkUrlForFeishu(linkMatch[2]) } },
          },
        });
      } else {
        elements.push({ text_run: { content: raw } });
      }
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      const inner = raw.slice(1, -1);
      if (inner) {
        elements.push({
          text_run: {
            content: inner,
            text_element_style: { italic: true },
          },
        });
      }
    }
    lastIndex = match.index + raw.length;
  }

  if (lastIndex < text.length) {
    elements.push({ text_run: { content: text.slice(lastIndex) } });
  }

  return elements.length ? elements : [{ text_run: { content: EMPTY_TEXT_PLACEHOLDER } }];
}

function buildTextEntity(markdown) {
  return { elements: parseMarkdownToElements(markdown) };
}

function buildTextBlock(blockType, markdown) {
  const key = getBlockDataKey(blockType);
  return {
    block_type: blockType,
    [key]: buildTextEntity(markdown),
  };
}

function getBlockDataKey(blockType) {
  if (blockType >= 3 && blockType <= 11) return `heading${blockType - 2}`;
  if (blockType === BLOCK_TYPE_BULLET) return 'bullet';
  if (blockType === BLOCK_TYPE_ORDERED) return 'ordered';
  if (blockType === BLOCK_TYPE_CODE) return 'code';
  if (blockType === BLOCK_TYPE_TEXT) return 'text';
  throw new Error(`未知文本块类型：${blockType}`);
}

function convertMarkdownToDocxBlocks(markdown, preferredType = BLOCK_TYPE_TEXT) {
  // 只做 trimEnd，保留行首缩进空格（列表子级缩进依赖此空格）
  const normalized = String(markdown || '').replace(/\r\n/g, '\n').trimEnd();
  if (!normalized.trim()) return [buildTextBlock(preferredType, '')];
  const isHeading = preferredType >= 3 && preferredType <= 11;
  if (isHeading) return [buildTextBlock(preferredType, normalized.trim())];

  const lines = normalized.split('\n').map((line) => line.replace(/\s+$/g, ''));
  const nonEmpty = lines.filter((line) => line.trim());
  const isListOnly = nonEmpty.length > 0 && nonEmpty.every((line) => parseListPrefix(line));
  if (isListOnly) {
    return nonEmpty.map((line) => convertLineToBlock(line));
  }
  const hasList = nonEmpty.some((line) => parseListPrefix(line));
  const isMultiLine = nonEmpty.length > 1;
  if (hasList || isMultiLine) {
    return nonEmpty.map((line) => convertLineToBlock(line));
  }
  return [buildTextBlock(preferredType, normalized.trimEnd())];
}

function convertLineToBlock(line) {
  const parsed = parseListPrefix(line);
  if (parsed) {
    const isBullet = /^[-*+]$/.test(parsed.marker);
    const blockType = isBullet ? BLOCK_TYPE_BULLET : BLOCK_TYPE_ORDERED;
    const block = buildTextBlock(blockType, parsed.body || '');
    const indentLevel = parsed.indent ? Math.floor(parsed.indent.length / 2) : 0;
    if (indentLevel > 0) block._indentLevel = indentLevel;
    return block;
  }
  return buildTextBlock(BLOCK_TYPE_TEXT, line);
}

function createDocxImagePlaceholder(src) {
  return {
    block_type: BLOCK_TYPE_IMAGE,
    image: {},
    _imageSrc: src,
  };
}

function createDividerBlock() {
  return {
    block_type: BLOCK_TYPE_DIVIDER,
    divider: {},
  };
}

function inferHeadingBlockType(type) {
  const level = Number(String(type || '').slice(1));
  if (!Number.isFinite(level) || level < 1 || level > 9) return null;
  return level + 2;
}

function convertRootBlockToLinearChildren(block) {
  if (!block) return null;
  if (/^h[1-9]$/.test(block.type)) {
    const blockType = inferHeadingBlockType(block.type);
    // 走 descendant 节点形态（带 block_id + children），嵌套缩进通过父子关系渲染；
    // flushNonImage 会根据是否含嵌套选 docxCreateDescendants / docxCreateChildren 两条路径。
    return createDescendantTextNodes(block?.content?.markdown || block?.content?.text || '', blockType);
  }
  if (block.type === 'paragraph') {
    if (block?.content?.type === 'image') {
      return [createDocxImagePlaceholder(block.content.src)];
    }
    return createDescendantTextNodes(block?.content?.markdown || '', BLOCK_TYPE_TEXT);
  }
  if (block.type === 'divider') {
    return [createDividerBlock()];
  }
  return null;
}

function createTempId(prefix) {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/**
 * 把 markdown 转为飞书 descendant 节点列表。
 * 列表子级通过 children 父子关系实现缩进（docx v1 不支持 style.list.indentLevel）。
 * 返回的是**平铺**的 descriptor 数组，但 children 字段已正确指向子节点 block_id。
 */
/**
 * 把 markdown 转为带 `_indentLevel` 的扁平 raw 节点（已分配 block_id 但未建父子关系）。
 * 供 createDescendantTextNodes（单 block 场景）与 writeBlocksToDocument（跨 block 累积）共用。
 * 纯数据转换，不含 clamp / sort / 父子建模；这三步由 buildDescendantFromRawNodes 统一做。
 */
function convertMarkdownToRawNodes(markdown, preferredType = BLOCK_TYPE_TEXT) {
  const rawBlocks = convertMarkdownToDocxBlocks(markdown, preferredType);
  return rawBlocks.map((child) => {
    const level = child._indentLevel || 0;
    const { _indentLevel: _il, ...rest } = child;
    return { block_id: createTempId('text'), ...rest, children: [], _indentLevel: level };
  });
}

/**
 * 把扁平 raw 节点（可能来自多个连续 paragraph）组装成飞书 descendant 节点数组：
 *   1) 顺序 clamp indent：第一行必须 = 0，后续行 ≤ 前一行 + 1；
 *   2) 按 clamped level 建立父子关系（每个节点挂到最近的、level 比自己小的前驱）；
 *   3) 按 BFS 层级排序（同层连续、浅层在前），满足 docx v1 descendant API 约束。
 * 多个 paragraph 的 raw 顺接后统一调用本函数，跨 block 的 "上一 paragraph 末尾行" 就会
 * 成为当前 paragraph 首行缩进合法的父——实现 "连续 paragraph 之间可跨 block 挂父子"。
 */
function buildDescendantFromRawNodes(rawNodes) {
  if (!rawNodes.length) return [];

  // Clamp：第一行必须 level 0，后续 level ≤ 前一行 + 1；兜住 MD 源跳级 / 孤儿深缩进。
  let prevLevel = 0;
  for (let i = 0; i < rawNodes.length; i++) {
    const raw = rawNodes[i]._indentLevel || 0;
    const maxAllowed = i === 0 ? 0 : prevLevel + 1;
    rawNodes[i]._indentLevel = Math.min(raw, maxAllowed);
    prevLevel = rawNodes[i]._indentLevel;
  }

  const hasIndent = rawNodes.some((n) => n._indentLevel > 0);
  if (!hasIndent) {
    return rawNodes.map((node) => {
      const { _indentLevel: _il, ...rest } = node;
      return rest;
    });
  }

  // parentStack[level] = 该层级最后一个节点的 index
  const parentStack = [];
  for (let i = 0; i < rawNodes.length; i++) {
    const level = rawNodes[i]._indentLevel;
    parentStack[level] = i;
    for (let d = level + 1; d < parentStack.length; d++) parentStack[d] = undefined;
    if (level > 0) {
      for (let p = level - 1; p >= 0; p--) {
        if (parentStack[p] != null) {
          rawNodes[parentStack[p]].children.push(rawNodes[i].block_id);
          break;
        }
      }
    }
  }

  const childIds = new Set();
  for (const node of rawNodes) {
    for (const cid of node.children) childIds.add(cid);
  }

  // BFS 排序：同层连续、浅层在前，满足 descendant API 对层级顺序的要求。
  // 否则多层嵌套（如 bullet→bullet 两层）会返回 1770001 invalid param。
  const stamped = rawNodes.map((node, originalIndex) => {
    const rest = { ...node };
    if (childIds.has(rest.block_id)) rest._isChild = true;
    rest._originalIndex = originalIndex;
    return rest;
  });
  stamped.sort((a, b) => {
    if (a._indentLevel !== b._indentLevel) return a._indentLevel - b._indentLevel;
    return a._originalIndex - b._originalIndex;
  });
  return stamped.map((node) => {
    const { _indentLevel: _il, _originalIndex: _oi, ...rest } = node;
    return rest;
  });
}

/**
 * 把单段 markdown 转为飞书 descendant 节点列表（单 block 场景）。
 * 列表子级通过 children 父子关系实现缩进（docx v1 不支持 style.list.indentLevel）。
 * 跨 block 合并场景请直接用 convertMarkdownToRawNodes + buildDescendantFromRawNodes。
 */
function createDescendantTextNodes(markdown, preferredType = BLOCK_TYPE_TEXT) {
  return buildDescendantFromRawNodes(convertMarkdownToRawNodes(markdown, preferredType));
}

function createCellContentNodes(cell) {
  const descriptors = [];
  const elements = Array.isArray(cell?.elements) ? cell.elements : [];
  if (!elements.length) return createDescendantTextNodes('', BLOCK_TYPE_TEXT);

  // 收集连续的 text element markdown，合并后一次性建立父子关系
  let pendingTextLines = [];
  function flushTextLines() {
    if (!pendingTextLines.length) return;
    const combined = pendingTextLines.join('\n');
    descriptors.push(...createDescendantTextNodes(combined, BLOCK_TYPE_TEXT));
    pendingTextLines = [];
  }

  for (const element of elements) {
    if (!element) continue;
    if (element.type === 'image') {
      flushTextLines();
      descriptors.push({
        block_id: createTempId('image'),
        ...createDocxImagePlaceholder(element.src),
        children: [],
      });
      continue;
    }
    if (element.type === 'mermaid' || element.type === 'mindmap') {
      flushTextLines();
      descriptors.push({
        block_id: createTempId('board'),
        _boardCode: element.code || '',
        _boardType: element.type,
        children: [],
      });
      continue;
    }
    pendingTextLines.push(element.markdown || '');
  }
  flushTextLines();
  return descriptors.length ? descriptors : createDescendantTextNodes('', BLOCK_TYPE_TEXT);
}

/** 发往飞书 descendant API 时去掉本地占位字段，避免产生空图片块且无法绑定素材 */
function stripDescendantNodeForApi(node) {
  const {
    _isChild: _ic,
    _imageSrc,
    _boardCode,
    _boardType,
    ...rest
  } = node;
  return rest;
}

/**
 * 与嵌套单元格 nodes 树一致的 DFS 顺序收集图片 src（用于与飞书侧 IMAGE block 顺序对齐）
 */
function collectNestedImageSrcsFromNodes(nodes) {
  const byId = new Map((nodes || []).map((n) => [n.block_id, n]));
  const roots = (nodes || []).filter((n) => !n._isChild);
  const out = [];
  function walk(n) {
    if (n.block_type === BLOCK_TYPE_IMAGE && n._imageSrc) out.push(n._imageSrc);
    const ch = Array.isArray(n.children) ? n.children : [];
    for (const cid of ch) {
      const child = byId.get(cid);
      if (child) walk(child);
    }
  }
  for (const r of roots) walk(r);
  return out;
}

/** 自 rootBlockId 起前序 DFS 列出块（含分页），顺序与飞书文档树一致 */
async function listDescendantBlocksPreOrder(state, accessToken, documentId, rootBlockId) {
  const out = [];
  async function walk(id) {
    let pageToken = '';
    do {
      const data = await docxGetChildren(state, accessToken, documentId, id, pageToken);
      const items = Array.isArray(data.items) ? data.items : [];
      for (const item of items) {
        out.push(item);
        await walk(item.block_id);
      }
      pageToken = data.has_more ? (data.page_token || '') : '';
    } while (pageToken);
  }
  await walk(rootBlockId);
  return out;
}

async function uploadNestedCellImagesAfterDescendant(state, accessToken, documentId, cellId, nodes, addWorkUnits) {
  const srcs = collectNestedImageSrcsFromNodes(nodes);
  if (!srcs.length) return;
  const flat = await listDescendantBlocksPreOrder(state, accessToken, documentId, cellId);
  const imageBlocks = flat.filter((b) => b.block_type === BLOCK_TYPE_IMAGE);
  if (imageBlocks.length !== srcs.length) {
    throw new Error(`嵌套单元格图片数量不一致：飞书 ${imageBlocks.length}，本地 ${srcs.length}`);
  }
  for (let i = 0; i < srcs.length; i += 1) {
    await uploadAndBindImage(state, accessToken, documentId, imageBlocks[i].block_id, srcs[i]);
    addWorkUnits?.(1, '上传表格内图片');
  }
}

/**
 * Markmap 大綱 → 飛書 plantuml mindmap：必須去掉行內 `#`，並保證單根（與 PRD2MD feishu-api-plugin 一致）。
 */
function convertMarkmapBodyToFeishuMindmap(body) {
  const lines = String(body || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((line) => line.trim());
  if (!lines.length) return '  空白思维导图';

  let minH = null;
  let hasHeading = false;
  for (const line of lines) {
    const hm = line.match(/^(\s*)(#{1,6})\s+(.+)$/);
    if (hm) {
      hasHeading = true;
      const lv = hm[2].length;
      minH = minH === null ? lv : Math.min(minH, lv);
    }
  }

  const hasList = lines.some(
    (line) => /^(\s*)[-*+]\s+/.test(line) || /^(\s*)\d+\.\s+/.test(line),
  );
  const needSynthRoot = (minH !== null && minH > 1) || (!hasHeading && hasList);

  const out = [];
  if (needSynthRoot) {
    out.push('  PRD');
  }

  let lastHeadingDepth = needSynthRoot && !hasHeading ? 1 : needSynthRoot ? 2 : 1;

  for (const line of lines) {
    const hm = line.match(/^(\s*)(#{1,6})\s+(.+)$/);
    if (hm) {
      const hlv = hm[2].length;
      const title = hm[3].trim();
      const depth = needSynthRoot ? hlv - minH + 2 : hlv;
      lastHeadingDepth = depth;
      out.push(`${'  '.repeat(depth)}${title}`);
      continue;
    }
    const lm = line.match(/^(\s*)([-*+]|\d+\.)\s+(.+)$/);
    if (lm) {
      const indentLen = lm[1].replace(/\t/g, '  ').length;
      const listDepth = Math.floor(indentLen / 2) + 1;
      const depth = lastHeadingDepth + listDepth;
      out.push(`${'  '.repeat(depth)}${lm[3].trim()}`);
      continue;
    }
    const pl = line.match(/^(\s*)(.+)$/);
    if (pl && pl[2].trim()) {
      const text = pl[2].trim();
      if (/^#+\s/.test(text)) continue;
      out.push(`${'  '.repeat(lastHeadingDepth + 1)}${text}`);
    }
  }
  return out.join('\n');
}

function normalizeMindmapToMermaid(code) {
  const normalized = String(code || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return 'mindmap\n  空白思维导图';
  let body = normalized;
  if (/^\s*mindmap\b/i.test(body)) {
    body = body.replace(/^\s*mindmap\s*/i, '').trim();
  }
  const converted = convertMarkmapBodyToFeishuMindmap(body);
  return `mindmap\n${converted}`;
}

function inferMermaidDiagramType(code, fallback = 0) {
  const trimmed = String(code || '').trim();
  if (/^mindmap\b/i.test(trimmed)) return 1;
  if (/^sequenceDiagram\b/i.test(trimmed)) return 2;
  if (/^classDiagram\b/i.test(trimmed)) return 4;
  if (/^erDiagram\b/i.test(trimmed)) return 5;
  if (/^(graph|flowchart)\b/i.test(trimmed)) return 6;
  if (/^stateDiagram/i.test(trimmed) || /^journey\b/i.test(trimmed)) return 3;
  return fallback;
}

function createBoardBlock(height) {
  return {
    block_type: BLOCK_TYPE_BOARD,
    board: {
      align: 1,
      width: BOARD_WIDTH_DEFAULT,
      height,
    },
  };
}

function parseFeishuDocUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('请输入合法的飞书文档链接');
  }
  const match = url.pathname.match(/\/(docx|wiki)\/([A-Za-z0-9]+)/);
  if (!match) {
    throw new Error('暂只支持 docx / wiki 链接');
  }
  return {
    kind: match[1],
    token: match[2],
  };
}

async function getWikiNode(accessToken, wikiToken) {
  const url = `${FEISHU_WIKI_BASE_URL}/spaces/get_node?token=${encodeURIComponent(wikiToken)}`;
  const payload = await requestFeishuJson(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return payload.data?.node || null;
}

async function getDocumentInfo(accessToken, documentId) {
  const url = `${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}`;
  const payload = await requestFeishuJson(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return payload.data?.document || payload.data || null;
}

async function resolveDocumentFromUrl(accessToken, docUrl) {
  const parsed = parseFeishuDocUrl(docUrl);
  if (parsed.kind === 'docx') {
    const document = await getDocumentInfo(accessToken, parsed.token);
    return {
      documentId: parsed.token,
      document,
      sourceType: 'docx',
    };
  }
  const node = await getWikiNode(accessToken, parsed.token);
  const documentId = node?.obj_token;
  if (!documentId) throw new Error('当前 wiki 链接未解析出文档 ID');
  const document = await getDocumentInfo(accessToken, documentId);
  return {
    documentId,
    document,
    sourceType: 'wiki',
    wikiToken: parsed.token,
  };
}

async function docxGetChildren(state, accessToken, documentId, blockId, pageToken = '') {
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}/children`);
  url.searchParams.set('page_size', '500');
  if (pageToken) url.searchParams.set('page_token', pageToken);
  const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  }));
  return payload.data || {};
}

async function docxBatchDelete(state, accessToken, documentId, blockId, startIndex, endIndex) {
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}/children/batch_delete`);
  url.searchParams.set('document_revision_id', '-1');
  url.searchParams.set('client_token', crypto.randomUUID());
  return state.docxLimiter(() => requestFeishuJson(url.toString(), {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      start_index: startIndex,
      end_index: endIndex,
    }),
  }));
}

async function docxCreateChildren(state, accessToken, documentId, parentBlockId, children, insertIndex) {
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(parentBlockId)}/children`);
  url.searchParams.set('document_revision_id', '-1');
  url.searchParams.set('client_token', crypto.randomUUID());
  const bodyObj = { children };
  if (insertIndex != null && insertIndex >= 0) bodyObj.index = insertIndex;
  const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(bodyObj),
  }));
  return payload.data || {};
}

async function docxBatchUpdate(state, accessToken, documentId, requests) {
  if (!requests.length) return {};
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks/batch_update`);
  url.searchParams.set('document_revision_id', '-1');
  url.searchParams.set('client_token', crypto.randomUUID());
  const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ requests }),
  }));
  return payload.data || {};
}

async function docxGetBlock(state, accessToken, documentId, blockId) {
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}`);
  url.searchParams.set('document_revision_id', '-1');
  const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  }));
  return payload.data?.block || payload.data || {};
}

async function docxPatchBlock(state, accessToken, documentId, blockId, patchBody) {
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}`);
  url.searchParams.set('document_revision_id', '-1');
  const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(patchBody),
  }));
  return payload.data || {};
}

/**
 * 分步创建表格：
 * 1. children/create 创建空 table（飞书自动生成 table_cell block_id）
 * 2. 逐个 cell 调用 children/create 填充内容（图片用三步法）
 * @param {((delta: number, message?: string) => void) | undefined} addWorkUnits - 每完成一张图 +1，表格块本身结束时 +1
 */
async function docxCreateTable(state, accessToken, documentId, block, insertIndex, addWorkUnits) {
  const headers = Array.isArray(block?.content?.headers) ? block.content.headers : [];
  const rows = Array.isArray(block?.content?.rows) ? block.content.rows : [];
  const rowCount = rows.length + 1;
  const columnCount = Math.max(headers.length, rows[0]?.length || 0);
  if (rowCount <= 0 || columnCount <= 0) {
    throw new Error('表格缺少列定义，无法同步');
  }
  if (columnCount > FEISHU_TABLE_CREATE_MAX_DIM) {
    throw new Error(`飞书表格列数上限为 ${FEISHU_TABLE_CREATE_MAX_DIM}，当前为 ${columnCount}，请拆分 PRD 表格`);
  }

  const colWidth = Math.floor(TABLE_PAGE_WIDTH_WIDER / columnCount);
  const columnWidthArray = Array.from({ length: columnCount }, () => colWidth);
  // 飞书创建块时 row_size 最多 9；超过则先按 9 行建骨架，再用 patch:insert_table_row 逐行追加
  const initialRowSize = Math.min(rowCount, FEISHU_TABLE_CREATE_MAX_DIM);
  const tableResult = await docxCreateChildren(state, accessToken, documentId, documentId, [{
    block_type: BLOCK_TYPE_TABLE,
    table: {
      property: {
        row_size: initialRowSize,
        column_size: columnCount,
        column_width: columnWidthArray,
        header_row: true,
      },
    },
  }], insertIndex);

  let tableBlock = (tableResult.children || []).find((item) => item.block_type === BLOCK_TYPE_TABLE);
  if (!tableBlock?.block_id) {
    throw new Error('创建表格失败：未返回 table block_id');
  }

  // 追加剩余行：每次 patch 末尾插入 1 行（row_index: -1）
  const extraRows = rowCount - initialRowSize;
  for (let i = 0; i < extraRows; i += 1) {
    await docxPatchBlock(state, accessToken, documentId, tableBlock.block_id, {
      insert_table_row: { row_index: -1 },
    });
  }

  // 追加完成后重新读取 cell_ids（按 row-major 顺序，包含所有行 × 列的 cell）
  let cellIds = Array.isArray(tableBlock?.children) ? tableBlock.children : [];
  if (extraRows > 0) {
    const refreshed = await docxGetBlock(state, accessToken, documentId, tableBlock.block_id);
    tableBlock = refreshed || tableBlock;
    cellIds = Array.isArray(tableBlock?.children) ? tableBlock.children : [];
  }

  if (cellIds.length !== rowCount * columnCount) {
    throw new Error(`表格单元格数量不匹配：期望 ${rowCount * columnCount}，实际 ${cellIds.length}`);
  }

  const allCellContents = [];
  for (const header of headers) {
    allCellContents.push(createDescendantTextNodes(String(header || ''), BLOCK_TYPE_TEXT));
  }
  for (const row of rows) {
    for (let colIndex = 0; colIndex < columnCount; colIndex += 1) {
      const cellData = row?.[colIndex];
      allCellContents.push(createCellContentNodes({ elements: cellData?.elements || [] }));
    }
  }

  // 一次回读所有 cell 拿到每个 cell 自带的空 text block id
  const cellChildrenData = await docxGetChildren(state, accessToken, documentId, tableBlock.block_id);
  const cellItems = Array.isArray(cellChildrenData.items) ? cellChildrenData.items : [];
  const emptyBlockIdByCell = new Map();
  for (const item of cellItems) {
    if (item.block_type === BLOCK_TYPE_TABLE_CELL && Array.isArray(item.children) && item.children.length > 0) {
      emptyBlockIdByCell.set(item.block_id, item.children[0]);
    }
  }

  // 辅助：判断 cell 内容是否包含嵌套列表（有 children 的节点）
  function hasNestedChildren(nodes) {
    return nodes.some((n) => Array.isArray(n.children) && n.children.length > 0);
  }

  // 辅助：从节点列表中提取干净的 schema（去除内部标记）
  function toCleanSchema(node) {
    const rest = { ...node };
    delete rest.block_id;
    delete rest.children;
    delete rest._isChild;
    return rest;
  }

  // 分类：哪些 cell 的第一个内容块是纯文本（可以 batch_update 改写），哪些需要额外处理
  const batchUpdateRequests = [];
  const cellsNeedExtraWork = [];

  for (let i = 0; i < cellIds.length; i += 1) {
    const cellId = cellIds[i];
    const cellChildren = allCellContents[i] || createDescendantTextNodes('', BLOCK_TYPE_TEXT);
    if (!cellChildren.length) continue;

    const nested = hasNestedChildren(cellChildren);
    const emptyBlockId = emptyBlockIdByCell.get(cellId);

    if (nested) {
      // 含嵌套列表：必须用 descendant API，无法 batch_update 首块
      cellsNeedExtraWork.push({ cellId, nodes: cellChildren, deleteFirst: true, nested: true });
    } else {
      const blockSchemas = cellChildren.map(toCleanSchema);
      const firstSchema = blockSchemas[0];
      const restSchemas = blockSchemas.slice(1);
      const firstIsText = firstSchema.block_type === BLOCK_TYPE_TEXT && !firstSchema._imageSrc && !firstSchema._boardCode;

      if (firstIsText && emptyBlockId) {
        const textData = firstSchema.text || {};
        batchUpdateRequests.push({
          block_id: emptyBlockId,
          update_text_elements: {
            elements: textData.elements || [{ text_run: { content: ' ' } }],
          },
        });
        if (restSchemas.length > 0) {
          cellsNeedExtraWork.push({ cellId, schemas: restSchemas, deleteFirst: false });
        }
      } else {
        cellsNeedExtraWork.push({ cellId, schemas: blockSchemas, deleteFirst: true });
      }
    }
  }

  // 一次 batch_update 改写所有纯文本 header/简单 cell（最多 200 个）
  for (let idx = 0; idx < batchUpdateRequests.length; idx += 200) {
    const slice = batchUpdateRequests.slice(idx, idx + 200);
    await docxBatchUpdate(state, accessToken, documentId, slice);
  }

  // 处理需要额外工作的 cell
  for (const work of cellsNeedExtraWork) {
    const { cellId, deleteFirst } = work;

    if (work.nested) {
      // 嵌套列表：用 descendant API 一次性创建带父子关系的块树
      const { nodes } = work;
      const topLevelIds = nodes.filter((n) => !n._isChild).map((n) => n.block_id);
      const descendants = nodes.map((n) => stripDescendantNodeForApi(n));
      await docxCreateDescendants(state, accessToken, documentId, cellId, {
        children_id: topLevelIds,
        descendants,
      });
      // descendant 写入的图片块默认为空壳，必须再 upload + replace_image（与非嵌套路径一致）
      await uploadNestedCellImagesAfterDescendant(state, accessToken, documentId, cellId, nodes, addWorkUnits);
      if (deleteFirst) {
        // 删除飞书自动创建的空 text block（它在 index 0）
        await docxBatchDelete(state, accessToken, documentId, cellId, 0, 1);
      }
      continue;
    }

    // 非嵌套：沿用原逻辑（children/create 平铺）
    const { schemas } = work;
    let batch = [];

    async function flushCellBatch() {
      if (!batch.length) return;
      for (let bIdx = 0; bIdx < batch.length; bIdx += MAX_LINEAR_BLOCKS_PER_REQUEST) {
        await docxCreateChildren(state, accessToken, documentId, cellId, batch.slice(bIdx, bIdx + MAX_LINEAR_BLOCKS_PER_REQUEST));
      }
      batch = [];
    }

    for (const schema of schemas) {
      if (schema._boardCode != null) {
        await flushCellBatch();
        await createBoardFromCode(state, accessToken, documentId, schema._boardCode, schema._boardType || 'mermaid', undefined, cellId);
      } else if (schema.block_type === BLOCK_TYPE_IMAGE && schema._imageSrc) {
        await flushCellBatch();
        await createAndUploadImage(
          state, accessToken, documentId, cellId, schema._imageSrc, undefined,
          () => addWorkUnits?.(1, '上传表格内图片'),
        );
      } else {
        const { _imageSrc: _s, _boardCode: _bc, _boardType: _bt, ...cleanSchema } = schema;
        batch.push(cleanSchema);
      }
    }
    await flushCellBatch();
    if (deleteFirst) {
      await docxBatchDelete(state, accessToken, documentId, cellId, 0, 1);
    }
  }

  addWorkUnits?.(1, '同步表格');
  return tableBlock;
}

async function docxCreateDescendants(state, accessToken, documentId, parentBlockId, requestBody) {
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(parentBlockId)}/descendant`);
  url.searchParams.set('document_revision_id', '-1');
  url.searchParams.set('client_token', crypto.randomUUID());
  const bodyToSend = { index: -1, ...requestBody };
  // 调试：把请求 body 写到文件
  try {
    fs.writeFileSync(path.join(process.cwd(), '.local', 'feishu-last-descendants-req.json'), JSON.stringify(bodyToSend, null, 2), 'utf-8');
  } catch { /* ignore */ }
  const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(bodyToSend),
  }));
  return payload.data || {};
}

/**
 * 三步法创建并上传图片到已有 Image Block：
 * 用 imageBlockId 作为 parent_node 上传素材，然后 patch 绑定 token
 */
async function uploadAndBindImage(state, accessToken, documentId, imageBlockId, src) {
  const resolved = await resolveImageSourceBuffer(src, state);

  const form = new FormData();
  form.set('file_name', resolved.fileName);
  form.set('parent_type', 'docx_image');
  form.set('parent_node', imageBlockId);
  form.set('size', String(resolved.buffer.byteLength));
  form.set('extra', JSON.stringify({ drive_route_token: documentId }));
  form.set('file', new Blob([resolved.buffer], { type: resolved.mimeType }), resolved.fileName);
  const payload = await state.uploadLimiter(() => requestFeishuForm(FEISHU_DRIVE_UPLOAD_URL, form, accessToken));
  const fileToken = payload.data?.file_token;
  if (!fileToken) throw new Error(`图片上传失败：${src}`);

  // 显式传 width / height：否则飞书会用素材原始像素宽当 px 显示，宽度异常的图（如 261px、2504px）会被压成微缩正方形
  const dims = getImageDimensionsFromBuffer(resolved.buffer);
  const targetWidth = TABLE_PAGE_WIDTH_WIDER;
  const targetHeight = dims && dims.width > 0
    ? Math.max(1, Math.round((targetWidth * dims.height) / dims.width))
    : Math.max(1, Math.round(targetWidth * 0.75));
  await docxPatchBlock(state, accessToken, documentId, imageBlockId, {
    replace_image: {
      token: fileToken,
      width: targetWidth,
      height: targetHeight,
    },
  });
  return fileToken;
}

/**
 * 在指定 parentBlockId 下创建图片并上传（三步法一体化）。
 * 返回创建的 Image Block 信息。
 */
async function createAndUploadImage(state, accessToken, documentId, parentBlockId, src, insertIndex, onUploaded) {
  const imgResult = await docxCreateChildren(state, accessToken, documentId, parentBlockId, [{ block_type: BLOCK_TYPE_IMAGE, image: {} }], insertIndex);
  const imgBlock = (imgResult.children || []).find((c) => c.block_type === BLOCK_TYPE_IMAGE);
  if (!imgBlock) throw new Error(`创建 Image Block 失败：${src}`);
  await uploadAndBindImage(state, accessToken, documentId, imgBlock.block_id, src);
  onUploaded?.();
  return imgBlock;
}

/**
 * 在指定父块下创建画板并注入 Mermaid / Mindmap 代码。
 * parentBlockId 缺省时挂到文档根层（documentId）；传入 cellId 时可挂入表格单元格。
 * insertIndex 仅对根层生效（单元格内追加不传 index）。
 */
async function createBoardFromCode(state, accessToken, documentId, code, type, insertIndex, parentBlockId) {
  const actualParentId = parentBlockId ?? documentId;
  const createResult = await docxCreateChildren(
    state, accessToken, documentId, actualParentId,
    [createBoardBlock(type === 'mindmap' ? BOARD_HEIGHT_MINDMAP : BOARD_HEIGHT_DEFAULT)],
    parentBlockId == null ? insertIndex : undefined,
  );
  const boardBlock = (createResult.children || []).find((item) => item.block_type === BLOCK_TYPE_BOARD);
  const whiteboardId = boardBlock?.board?.token || boardBlock?.token;
  if (!whiteboardId) throw new Error('创建飞书画板成功，但未拿到 whiteboard_id');

  const mermaidCode = type === 'mindmap' ? normalizeMindmapToMermaid(code) : String(code || '');
  const diagramType = type === 'mindmap' ? 1 : inferMermaidDiagramType(mermaidCode, 0);
  const url = `${FEISHU_BOARD_BASE_URL}/whiteboards/${encodeURIComponent(whiteboardId)}/nodes/plantuml`;
  await state.boardLimiter(() => requestFeishuJson(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      plant_uml_code: mermaidCode,
      syntax_type: 2,
      style_type: 1,
      diagram_type: diagramType,
    }),
  }));
  return boardBlock?.block_id;
}

async function clearDocumentRootChildren(state, accessToken, documentId) {
  while (true) {
    const data = await docxGetChildren(state, accessToken, documentId, documentId);
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) return;
    await docxBatchDelete(state, accessToken, documentId, documentId, 0, items.length);
  }
}

/**
 * 将 PRD blocks 写入飞书文档。
 * @param {number|undefined} startInsertIndex - 在飞书文档中插入的起始 index（增量模式），undefined 时追加到末尾
 * @param {((delta: number, message?: string) => void) | undefined} addWorkUnits - 每完成一张图 +1，每完成一个根层 block +1（与 computeTotalWorkUnits 一致）
 * @returns {string[]} 创建成功后的飞书 root block_id 数组（与 prdBlocks 一一对应）
 */
async function writeBlocksToDocument(state, accessToken, documentId, blocks, addWorkUnits, startInsertIndex) {
  const report = typeof addWorkUnits === 'function' ? addWorkUnits : () => {};
  /**
   * linearBatch 每项：
   *   - { kind: 'image', payload }：单张图片占位块（独立 upload + replace_image 流程）
   *   - { kind: 'group', nodes }：来自单个 PRD root block 展开的 descendant 节点数组
   * 保留 group 边界是为了 flush 时按「PRD block 粒度」切片——不能把同一 paragraph 的
   * 父/子节点切到两次 descendant 请求里，否则父节点 children 指向的子 block_id 在第一次
   * 请求时还不存在，飞书会返回 1770001 invalid param。
   */
  let linearBatch = [];
  /** 当前 linearBatch 中尚未 flush 的根层 PRD block 个数 */
  let linearBatchBlockCount = 0;
  let currentInsertIndex = startInsertIndex;
  const createdBlockIds = [];

  function advanceIndex(count) {
    if (currentInsertIndex != null) currentInsertIndex += count;
  }

  async function flushLinearBatch() {
    if (!linearBatch.length) return;
    const blocksToCount = linearBatchBlockCount;
    linearBatchBlockCount = 0;
    /** @type {Array<Array<object>>} 每项是一个 group（来自单个 PRD block 的所有 descendant 节点） */
    let nonImageGroups = [];

    async function sendSlice(sliceGroups) {
      if (!sliceGroups.length) return;
      const flat = sliceGroups.flat();
      const hasNesting = flat.some((n) => Array.isArray(n?.children) && n.children.length > 0);

      if (hasNesting) {
        // 含列表子级缩进：走 descendant API，通过 children 父子关系渲染缩进
        // （docx v1 text/bullet/ordered 无 style.list.indentLevel，不能直接设缩进）。
        // 同批中可能混入无 block_id 的节点（如 divider），先补齐 block_id / children 字段。
        const normalizedSlice = flat.map((n) => {
          const base = n || {};
          const block_id = base.block_id || createTempId('desc');
          const children = Array.isArray(base.children) ? base.children : [];
          return { ...base, block_id, children };
        });
        const topLevelIds = normalizedSlice.filter((n) => !n._isChild).map((n) => n.block_id);
        // 飞书 children_id / descendants 单次上限 50：按顶层节点切批，子节点跟随其根。
        const byId = new Map(normalizedSlice.map((n) => [n.block_id, n]));
        function collectSubtree(rootId, out, seen) {
          if (seen.has(rootId)) return;
          seen.add(rootId);
          const node = byId.get(rootId);
          if (!node) return;
          out.push(node);
          for (const cid of node.children || []) collectSubtree(cid, out, seen);
        }
        for (let i = 0; i < topLevelIds.length; i += MAX_LINEAR_BLOCKS_PER_REQUEST) {
          const batchTopIds = topLevelIds.slice(i, i + MAX_LINEAR_BLOCKS_PER_REQUEST);
          const batchNodes = [];
          const seen = new Set();
          for (const tid of batchTopIds) collectSubtree(tid, batchNodes, seen);
          const descendants = batchNodes.map((n) => stripDescendantNodeForApi(n));
          await docxCreateDescendants(state, accessToken, documentId, documentId, {
            index: currentInsertIndex != null && currentInsertIndex >= 0 ? currentInsertIndex : -1,
            children_id: batchTopIds,
            descendants,
          });
          // descendant API 不直接返回新建块的真实 block_id 列表；
          // 用 fetchRootBlockIds 回查，按插入位置切片取真实顶层 ID。
          const liveIds = await fetchRootBlockIds(state, accessToken, documentId);
          const insertAt = currentInsertIndex != null && currentInsertIndex >= 0
            ? currentInsertIndex
            : (liveIds.length - batchTopIds.length);
          const realTopIds = liveIds.slice(insertAt, insertAt + batchTopIds.length);
          createdBlockIds.push(...realTopIds);
          advanceIndex(batchTopIds.length);
        }
      } else {
        // 无嵌套：走原 children API；strip 掉 descendant 节点的内部字段（block_id/children/_isChild）
        const apiChildren = flat.map((n) => {
          if (n == null) return n;
          const {
            block_id: _bid,
            children: _ch,
            _isChild: _ic,
            _imageSrc: _img,
            _boardCode: _bc,
            _boardType: _bt,
            ...rest
          } = n;
          return rest;
        });
        // 飞书 children/create 单次最多 50 个
        for (let i = 0; i < apiChildren.length; i += MAX_LINEAR_BLOCKS_PER_REQUEST) {
          const chunk = apiChildren.slice(i, i + MAX_LINEAR_BLOCKS_PER_REQUEST);
          const result = await docxCreateChildren(state, accessToken, documentId, documentId, chunk, currentInsertIndex);
          const ids = (result.children || []).map((c) => c.block_id).filter(Boolean);
          createdBlockIds.push(...ids);
          advanceIndex(ids.length);
        }
      }
    }

    async function flushNonImage() {
      if (!nonImageGroups.length) return;
      // 按 group 边界打包：累计节点数接近 MAX_LINEAR_BLOCKS_PER_REQUEST 时 flush。
      // 单个超大扁平 group 先按 50 切开，避免 children/create 99992402。
      let sliceGroups = [];
      let sliceCount = 0;
      for (const group of nonImageGroups) {
        if (!group.length) continue;
        const groupHasNesting = group.some((n) => Array.isArray(n?.children) && n.children.length > 0);
        if (!groupHasNesting && group.length > MAX_LINEAR_BLOCKS_PER_REQUEST) {
          if (sliceGroups.length) {
            await sendSlice(sliceGroups);
            sliceGroups = [];
            sliceCount = 0;
          }
          for (let i = 0; i < group.length; i += MAX_LINEAR_BLOCKS_PER_REQUEST) {
            await sendSlice([group.slice(i, i + MAX_LINEAR_BLOCKS_PER_REQUEST)]);
          }
          continue;
        }
        if (sliceGroups.length && sliceCount + group.length > MAX_LINEAR_BLOCKS_PER_REQUEST) {
          await sendSlice(sliceGroups);
          sliceGroups = [];
          sliceCount = 0;
        }
        sliceGroups.push(group);
        sliceCount += group.length;
      }
      await sendSlice(sliceGroups);
      nonImageGroups = [];
    }

    for (const item of linearBatch) {
      if (item.kind === 'image') {
        await flushNonImage();
        const imgBlock = await createAndUploadImage(
          state, accessToken, documentId, documentId, item.payload._imageSrc, currentInsertIndex,
          () => report(1, '上传图片'),
        );
        if (imgBlock?.block_id) {
          createdBlockIds.push(imgBlock.block_id);
          advanceIndex(1);
        }
      } else {
        nonImageGroups.push(item.nodes);
      }
    }
    await flushNonImage();
    linearBatch = [];
    if (blocksToCount > 0) {
      report(blocksToCount, blocksToCount > 1 ? `已写入 ${blocksToCount} 个内容块` : '已写入内容');
    }
  }

  // 连续 paragraph(text) 的 raw 节点累积：跨 block 共用一次 buildDescendantFromRawNodes，
  // 让"上一 paragraph 末尾行"成为"当前 paragraph 首行缩进"的合法父，自然实现跨 block 挂父子。
  // 非 paragraph-text 的 block（heading / paragraph-image / divider / table / mermaid / mindmap）
  // 一律打断累积，保持独立 group / 独立 API 调用的原有行为。
  let paragraphTextRawAccum = null;
  function flushParagraphAccum() {
    if (!paragraphTextRawAccum) return;
    if (paragraphTextRawAccum.length) {
      const stamped = buildDescendantFromRawNodes(paragraphTextRawAccum);
      if (stamped.length) linearBatch.push({ kind: 'group', nodes: stamped });
    }
    paragraphTextRawAccum = null;
  }

  for (const block of blocks || []) {
    // 可合并 paragraph(text)：累积 raw 节点，不走 convertRootBlockToLinearChildren 的 stamp 路径
    if (block?.type === 'paragraph' && block?.content?.type !== 'image') {
      const raws = convertMarkdownToRawNodes(block?.content?.markdown || '', BLOCK_TYPE_TEXT);
      if (paragraphTextRawAccum == null) paragraphTextRawAccum = [];
      paragraphTextRawAccum.push(...raws);
      linearBatchBlockCount += 1;
      continue;
    }

    // 其它任何 block 打断 paragraph-text 合并
    flushParagraphAccum();

    const linearChildren = convertRootBlockToLinearChildren(block);
    if (linearChildren) {
      // paragraph-content=image 返回 [imagePlaceholder]；heading/divider 返回 descendant 节点数组。
      const isImageOnly = linearChildren.length === 1
        && linearChildren[0]?.block_type === BLOCK_TYPE_IMAGE
        && linearChildren[0]?._imageSrc;
      if (isImageOnly) {
        linearBatch.push({ kind: 'image', payload: linearChildren[0] });
      } else {
        linearBatch.push({ kind: 'group', nodes: linearChildren });
      }
      linearBatchBlockCount += 1;
      continue;
    }

    await flushLinearBatch();

    if (block?.type === 'table') {
      const tableBlock = await docxCreateTable(state, accessToken, documentId, block, currentInsertIndex, report);
      const tableBlockId = tableBlock?.block_id;
      if (tableBlockId) {
        createdBlockIds.push(tableBlockId);
        advanceIndex(1);
      }
      continue;
    }

    if (block?.type === 'mermaid') {
      const bid = await createBoardFromCode(state, accessToken, documentId, block?.content?.code || '', 'mermaid', currentInsertIndex);
      if (bid) {
        createdBlockIds.push(bid);
        advanceIndex(1);
      }
      report(1, '同步 Mermaid');
      continue;
    }

    if (block?.type === 'mindmap') {
      const bid = await createBoardFromCode(state, accessToken, documentId, block?.content?.code || '', 'mindmap', currentInsertIndex);
      if (bid) {
        createdBlockIds.push(bid);
        advanceIndex(1);
      }
      report(1, '同步思维导图');
      continue;
    }

    throw new Error(`暂不支持的 PRD block 类型：${block?.type || 'unknown'}`);
  }

  flushParagraphAccum();
  await flushLinearBatch();
  return createdBlockIds;
}

async function runSyncJob(state, job) {
  const config = buildFeishuConfig();
  const auth = await ensureValidAccessToken(state, config);
  const accessToken = auth.accessToken;
  const { docUrl, blocks, sourceSlug, sourceTitle } = job.payload;
  // 把当前 job 对应的 doc slug 挂到 state，让 resolveImageSourceBuffer 能解析 ./assets/X 相对路径。
  state.currentSyncSlug = String(sourceSlug || '').replace(/[^a-z0-9_-]/gi, '');
  const resolved = await resolveDocumentFromUrl(accessToken, docUrl);

  updateJob(job, {
    status: 'running',
    phase: 'validating',
    percent: 5,
    message: `已连接目标文档：${resolved.document?.title || resolved.documentId}`,
  });

  const newSignatures = computeBlockSignatures(blocks);
  const snapshot = loadSnapshot(state, resolved.documentId);
  const sourceIdentity = normalizeSnapshotSourceIdentity(sourceSlug, sourceTitle);
  const currentSourceLabel = formatSnapshotSourceLabel(sourceIdentity) || '当前 PRD';

  let syncMode = 'full';
  let diff = null;
  let fullSyncReason = '';
  let resetReason = '';

  if (snapshot && Array.isArray(snapshot.signatures)) {
    if (!isSameSnapshotSource(snapshot, sourceSlug, sourceTitle)) {
      const previousSourceLabel = formatSnapshotSourceLabel(snapshot);
      if (previousSourceLabel) {
        fullSyncReason = `检测到目标文档上次绑定来源为「${previousSourceLabel}」，本次来源为「${currentSourceLabel}」，将执行全量覆盖`;
        resetReason = 'source-changed';
      } else {
        fullSyncReason = '检测到目标文档已有旧同步快照，但缺少来源标识，本次将执行全量覆盖';
        resetReason = 'snapshot-source-missing';
      }
      updateJob(job, {
        phase: 'validating',
        percent: 10,
        message: fullSyncReason,
      });
    } else {
      updateJob(job, {
        phase: 'diffing',
        percent: 8,
        message: '正在对比本地快照差异',
      });

      diff = diffSignatures(snapshot.signatures, newSignatures);
      const hasLocalChanges = diff.oldStart < diff.oldEnd || diff.newStart < diff.newEnd;

      updateJob(job, {
        phase: 'verifying-snapshot',
        percent: 12,
        message: '正在回读飞书文档校验快照',
      });
      const liveBlockIds = await fetchRootBlockIds(state, accessToken, resolved.documentId);
      const snapshotIds = snapshot.feishuRootBlockIds || [];
      const feishuUnchanged = liveBlockIds.length === snapshotIds.length
        && liveBlockIds.every((id, i) => id === snapshotIds[i]);

      if (!hasLocalChanges && feishuUnchanged) {
        updateJob(job, {
          status: 'succeeded',
          phase: 'completed',
          percent: 100,
          message: '无变更，跳过同步',
          result: {
            documentId: resolved.documentId,
            documentTitle: resolved.document?.title || '',
            sourceSlug,
            sourceTitle,
            blockCount: 0,
            targetUrl: docUrl,
            incremental: true,
            changedBlocks: 0,
          },
        });
        return;
      }

      if (!hasLocalChanges && !feishuUnchanged) {
        syncMode = 'full';
        diff = null;
      } else if (feishuUnchanged) {
        syncMode = 'incremental';
      } else {
        syncMode = 'full';
        diff = null;
      }
    }
  }

  if (syncMode === 'full') {
    updateJob(job, {
      phase: 'clearing-document',
      percent: 15,
      message: fullSyncReason || '正在清空目标文档旧内容（全量同步）',
    });
    await clearDocumentRootChildren(state, accessToken, resolved.documentId);

    updateJob(job, {
      phase: 'writing-blocks',
      percent: 20,
      message: '正在写入 PRD 块（含图片即时上传）',
    });
    const totalWU = computeTotalWorkUnits(blocks);
    let doneWU = 0;
    function addWorkUnits(delta, message) {
      doneWU += delta;
      const percent = totalWU ? 20 + Math.round((doneWU / totalWU) * 75) : 95;
      updateJob(job, {
        phase: 'writing-blocks',
        percent: Math.min(95, percent),
        message: message || '正在写入内容',
      });
    }
    const createdIds = await writeBlocksToDocument(state, accessToken, resolved.documentId, blocks, addWorkUnits);

    saveSnapshot(state, {
      documentId: resolved.documentId,
      docUrl,
      sourceSlug: sourceIdentity.sourceSlug,
      sourceTitle: sourceIdentity.sourceTitle,
      signatures: newSignatures,
      feishuRootBlockIds: createdIds,
      syncedAt: nowIso(),
    });

    updateJob(job, {
      status: 'succeeded',
      phase: 'completed',
      percent: 100,
      message: resetReason
        ? '检测到同步来源已切换，已执行全量覆盖同步'
        : '全量同步完成',
      result: {
        documentId: resolved.documentId,
        documentTitle: resolved.document?.title || '',
        sourceSlug,
        sourceTitle,
        blockCount: Array.isArray(blocks) ? blocks.length : 0,
        targetUrl: docUrl,
        incremental: false,
        resetReason,
        fullSyncReason,
      },
    });
    return;
  }

  // ─── 增量同步 ──────────────────────────────────────────────
  const oldIds = snapshot.feishuRootBlockIds;
  const deleteCount = diff.oldEnd - diff.oldStart;
  const insertBlocks = blocks.slice(diff.newStart, diff.newEnd);
  const changedCount = Math.max(deleteCount, insertBlocks.length);

  updateJob(job, {
    phase: 'incremental-delete',
    percent: 20,
    message: `增量同步：删除 ${deleteCount} 个旧块`,
  });

  // 从高 index 向低 index 删除，避免 index 偏移
  if (deleteCount > 0) {
    await docxBatchDelete(state, accessToken, resolved.documentId, resolved.documentId, diff.oldStart, diff.oldEnd);
  }

  updateJob(job, {
    phase: 'incremental-insert',
    percent: 35,
    message: `增量同步：插入 ${insertBlocks.length} 个新块`,
  });

  let insertedIds = [];
  if (insertBlocks.length > 0) {
    const insTotal = computeTotalWorkUnits(insertBlocks);
    let insDone = 0;
    function addInsertWorkUnits(delta, message) {
      insDone += delta;
      const percent = insTotal ? 35 + Math.round((insDone / insTotal) * 60) : 95;
      updateJob(job, {
        phase: 'incremental-insert',
        percent: Math.min(95, percent),
        message: message || '增量写入',
      });
    }
    insertedIds = await writeBlocksToDocument(
      state, accessToken, resolved.documentId, insertBlocks,
      addInsertWorkUnits,
      diff.oldStart,
    );
  }

  // 重建完整的 feishuRootBlockIds：头部不变 + 新插入的 + 尾部不变
  const newFeishuBlockIds = [
    ...oldIds.slice(0, diff.oldStart),
    ...insertedIds,
    ...oldIds.slice(diff.oldEnd),
  ];

  saveSnapshot(state, {
    documentId: resolved.documentId,
    docUrl,
    sourceSlug: sourceIdentity.sourceSlug,
    sourceTitle: sourceIdentity.sourceTitle,
    signatures: newSignatures,
    feishuRootBlockIds: newFeishuBlockIds,
    syncedAt: nowIso(),
  });

  updateJob(job, {
    status: 'succeeded',
    phase: 'completed',
    percent: 100,
    message: `增量同步完成（变更 ${changedCount} 个块）`,
    result: {
      documentId: resolved.documentId,
      documentTitle: resolved.document?.title || '',
      sourceSlug,
      sourceTitle,
      blockCount: insertBlocks.length,
      targetUrl: docUrl,
      incremental: true,
      changedBlocks: changedCount,
    },
  });
}

function buildCallbackRedirect(baseUrl, params) {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') url.searchParams.set(key, String(value));
  }
  return url.toString();
}

async function fetchDocxRawContent(state, accessToken, documentId) {
  const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/raw_content`);
  url.searchParams.set('lang', '0');
  const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  }));
  return String(payload.data?.content ?? '');
}

/**
 * 分页拉取文档全部块（与 raw_content 不同，含标题层级、图片 token、表格结构等）。
 * 权限与读 raw_content 相同（docx:document / docx:document:readonly），不新增 scope。
 */
async function docxListAllDocumentBlocks(state, accessToken, documentId) {
  const all = [];
  let pageToken = '';
  do {
    const url = new URL(`${FEISHU_DOCX_BASE_URL}/documents/${encodeURIComponent(documentId)}/blocks`);
    url.searchParams.set('page_size', '500');
    url.searchParams.set('document_revision_id', '-1');
    if (pageToken) url.searchParams.set('page_token', pageToken);
    const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    }));
    const data = payload.data || {};
    const items = Array.isArray(data.items) ? data.items : [];
    all.push(...items);
    pageToken = data.has_more ? String(data.page_token || '') : '';
  } while (pageToken);
  return all;
}

async function feishuBatchGetTmpDownloadUrls(state, accessToken, fileTokens) {
  const unique = [...new Set((fileTokens || []).filter(Boolean))];
  const map = new Map();
  for (let i = 0; i < unique.length; i += 5) {
    const batch = unique.slice(i, i + 5);
    const url = new URL(FEISHU_DRIVE_BATCH_TMP_DOWNLOAD_URL);
    for (const t of batch) {
      url.searchParams.append('file_tokens', t);
    }
    const payload = await state.docxLimiter(() => requestFeishuJson(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    }));
    for (const row of payload.data?.tmp_download_urls || []) {
      if (row?.file_token && row?.tmp_download_url) {
        map.set(row.file_token, row.tmp_download_url);
      }
    }
  }
  return map;
}

function feishuGetStructuredTextPayload(block) {
  if (!block) return null;
  const bt = block.block_type;
  if (bt >= 3 && bt <= 11) {
    const key = `heading${bt - 2}`;
    return block[key] || null;
  }
  if (bt === BLOCK_TYPE_TEXT) return block.text || null;
  if (bt === BLOCK_TYPE_BULLET) return block.bullet || null;
  if (bt === BLOCK_TYPE_ORDERED) return block.ordered || null;
  if (bt === BLOCK_TYPE_CODE) return block.code || null;
  if (bt === BLOCK_TYPE_QUOTE) return block.quote || null;
  if (bt === BLOCK_TYPE_CALLOUT) return block.callout || null;
  return null;
}

function feishuSafeImageAlt(raw) {
  const s = String(raw ?? '').trim().replace(/\]/g, '');
  return s || '飞书图片';
}

/** 飞书标题等：只拼纯文案，不根据 bold 生成 **（避免下游 `# **…**` 与 remark 转义成 `\\*`） */
function feishuElementsToPlainText(elements) {
  if (!Array.isArray(elements) || !elements.length) return '';
  const parts = [];
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (el.text_run?.content != null) {
      parts.push(String(el.text_run.content));
      continue;
    }
    if (el.mention_user) {
      const name = el.mention_user.name
        || el.mention_user.user?.name
        || el.mention_user.user_id
        || '用户';
      parts.push(`@${name}`);
      continue;
    }
    if (el.mention_doc) {
      parts.push(`@${el.mention_doc.title || el.mention_doc.obj_id || '文档'}`);
      continue;
    }
    if (el.equation?.content) parts.push(String(el.equation.content));
  }
  return parts.join('');
}

function feishuElementsToMarkdown(elements, urlByToken) {
  if (!Array.isArray(elements) || !elements.length) return '';
  const parts = [];
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (el.text_run?.content != null) {
      let chunk = String(el.text_run.content);
      const st = el.text_run.text_element_style || {};
      if (st.link?.url) {
        const u = String(st.link.url);
        chunk = `[${chunk}](${u})`;
      } else {
        if (st.bold) chunk = `**${chunk}**`;
        if (st.italic) chunk = `*${chunk}*`;
        if (st.strikethrough) chunk = `~~${chunk}~~`;
        if (st.inline_code) chunk = `\`${chunk.replace(/`/g, '')}\``;
      }
      parts.push(chunk);
      continue;
    }
    if (el.mention_user) {
      const name = el.mention_user.name
        || el.mention_user.user?.name
        || el.mention_user.user_id
        || '用户';
      parts.push(`@${name}`);
      continue;
    }
    if (el.mention_doc) {
      const t = el.mention_doc.title || el.mention_doc.obj_id || '文档';
      parts.push(`@${t}`);
      continue;
    }
    if (el.equation?.content) {
      parts.push(`$${el.equation.content}$`);
      continue;
    }
    if (el.file?.file_token) {
      const tok = el.file.file_token;
      const u = urlByToken.get(tok);
      if (u) parts.push(`![${feishuSafeImageAlt('内联文件')}](${u})`);
      else parts.push(`[内联文件](${tok})`);
      continue;
    }
    if (el.inline_block?.block_id) {
      parts.push(`[内联块:${el.inline_block.block_id}]`);
    }
  }
  return parts.join('');
}

function feishuCollectFileTokensFromElements(elements, bucket) {
  if (!Array.isArray(elements)) return;
  for (const el of elements) {
    if (el?.file?.file_token) bucket.push(el.file.file_token);
  }
}

function feishuCollectTokensRecursive(block, byId, bucket) {
  if (!block) return;
  if (block.block_type === BLOCK_TYPE_IMAGE && block.image?.token) {
    bucket.push(block.image.token);
  }
  if (block.block_type === BLOCK_TYPE_FILE && block.file?.token) {
    bucket.push(block.file.token);
  }
  const payload = feishuGetStructuredTextPayload(block);
  if (payload?.elements) feishuCollectFileTokensFromElements(payload.elements, bucket);
  for (const cid of block.children || []) {
    feishuCollectTokensRecursive(byId.get(cid), byId, bucket);
  }
}

function feishuFlattenCellMarkdown(block, byId, urlByToken) {
  const chunks = [];
  function walk(b) {
    if (!b) return;
    const bt = b.block_type;
    if (bt === BLOCK_TYPE_IMAGE && b.image?.token) {
      const u = urlByToken.get(b.image.token);
      if (u) chunks.push(`![${feishuSafeImageAlt(b.image.caption?.content)}](${u})`);
      return;
    }
    const textPayload = feishuGetStructuredTextPayload(b);
    if (textPayload?.elements) {
      const md = feishuElementsToMarkdown(textPayload.elements, urlByToken);
      if (md.trim()) chunks.push(md);
    }
    for (const cid of b.children || []) {
      walk(byId.get(cid));
    }
  }
  walk(block);
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

function feishuEscapePipeCell(s) {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * 将文档块树转为 Markdown 字符串，供现有 parseFeishuRawMdToBlocksResilient 消费。
 */
async function fetchDocxRichMarkdownFromBlocks(state, accessToken, documentId) {
  let items;
  try {
    items = await docxListAllDocumentBlocks(state, accessToken, documentId);
  } catch {
    return '';
  }
  if (!items.length) return '';
  const byId = new Map(items.map((b) => [b.block_id, b]));
  const root = byId.get(documentId)
    || items.find((b) => b.block_type === BLOCK_TYPE_PAGE)
    || null;

  const tokenBucket = [];
  if (root) feishuCollectTokensRecursive(root, byId, tokenBucket);
  else {
    for (const b of items) {
      if (b.parent_id === documentId) feishuCollectTokensRecursive(b, byId, tokenBucket);
    }
  }
  let urlByToken = new Map();
  try {
    urlByToken = await feishuBatchGetTmpDownloadUrls(state, accessToken, tokenBucket);
  } catch {
    urlByToken = new Map();
  }

  const lines = [];

  function emitParagraphFromBlock(block) {
    const payload = feishuGetStructuredTextPayload(block);
    if (!payload?.elements) return;
    const md = feishuElementsToMarkdown(payload.elements, urlByToken).trim();
    if (md) lines.push(md);
  }

  function visit(block, listDepth = 0) {
    if (!block) return;
    const bt = block.block_type;

    if (bt === BLOCK_TYPE_PAGE) {
      for (const cid of block.children || []) visit(byId.get(cid), 0);
      return;
    }

    if (bt >= 3 && bt <= 11) {
      const payload = feishuGetStructuredTextPayload(block);
      const title = feishuElementsToPlainText(payload?.elements || []).trim();
      if (title) {
        const level = Math.min(7, Math.max(1, bt - 2));
        lines.push(`${'#'.repeat(level)} ${title}`);
      }
      for (const cid of block.children || []) visit(byId.get(cid), 0);
      return;
    }

    if (bt === BLOCK_TYPE_TEXT) {
      emitParagraphFromBlock(block);
      for (const cid of block.children || []) visit(byId.get(cid), listDepth);
      return;
    }

    if (bt === BLOCK_TYPE_BULLET || bt === BLOCK_TYPE_ORDERED) {
      const payload = feishuGetStructuredTextPayload(block);
      const text = feishuElementsToMarkdown(payload?.elements || [], urlByToken).trim();
      const prefix = bt === BLOCK_TYPE_BULLET ? '- ' : '1. ';
      const pad = '  '.repeat(listDepth);
      if (text) lines.push(`${pad}${prefix}${text}`);
      for (const cid of block.children || []) {
        const child = byId.get(cid);
        if (!child) continue;
        if (child.block_type === BLOCK_TYPE_BULLET || child.block_type === BLOCK_TYPE_ORDERED) {
          visit(child, listDepth + 1);
        } else {
          visit(child, listDepth);
        }
      }
      return;
    }

    if (bt === BLOCK_TYPE_CODE) {
      const payload = feishuGetStructuredTextPayload(block);
      const body = feishuElementsToMarkdown(payload?.elements || [], urlByToken);
      const fenceBody = body.replace(/\r\n/g, '\n').trimEnd();
      lines.push(`\`\`\`\n${fenceBody}\n\`\`\``);
      return;
    }

    if (bt === BLOCK_TYPE_DIVIDER) {
      lines.push('---');
      return;
    }

    if (bt === BLOCK_TYPE_IMAGE) {
      const tok = block.image?.token;
      const u = tok ? urlByToken.get(tok) : '';
      const alt = feishuSafeImageAlt(block.image?.caption?.content);
      if (u) lines.push(`![${alt}](${u})`);
      else if (tok) lines.push(`> [图片未能获取临时下载链接，请在飞书中对照；token=${tok}]`);
      return;
    }

    if (bt === BLOCK_TYPE_TABLE) {
      const childIds = block.children || [];
      const cells = childIds.map((id) => byId.get(id)).filter((c) => c && c.block_type === BLOCK_TYPE_TABLE_CELL);
      const rs = Number(block.table?.property?.row_size) || 0;
      const cs = Number(block.table?.property?.column_size) || 0;
      if (!cells.length || !rs || !cs || cells.length !== rs * cs) {
        lines.push('> [表格结构异常或暂不支持解析，请到飞书核对]');
        for (const cid of childIds) visit(byId.get(cid), 0);
        return;
      }
      const rows = [];
      for (let r = 0; r < rs; r += 1) {
        const row = [];
        for (let c = 0; c < cs; c += 1) {
          const cell = cells[r * cs + c];
          row.push(feishuEscapePipeCell(feishuFlattenCellMarkdown(cell, byId, urlByToken)));
        }
        rows.push(row);
      }
      if (!rows.length) return;
      const sepRow = new Array(cs).fill('---');
      const outRows = [];
      outRows.push(`| ${rows[0].join(' | ')} |`);
      outRows.push(`| ${sepRow.join(' | ')} |`);
      for (let i = 1; i < rows.length; i += 1) {
        outRows.push(`| ${rows[i].join(' | ')} |`);
      }
      lines.push(outRows.join('\n'));
      return;
    }

    if (bt === BLOCK_TYPE_QUOTE || bt === BLOCK_TYPE_CALLOUT) {
      emitParagraphFromBlock(block);
      for (const cid of block.children || []) visit(byId.get(cid), 0);
      return;
    }

    if (bt === BLOCK_TYPE_GRID) {
      lines.push('');
      for (const cid of block.children || []) visit(byId.get(cid), 0);
      lines.push('');
      return;
    }

    if (bt === BLOCK_TYPE_GRID_COLUMN) {
      for (const cid of block.children || []) visit(byId.get(cid), 0);
      lines.push('');
      return;
    }

    if (bt === BLOCK_TYPE_BITABLE) {
      lines.push('> [多维表格块需在飞书中查看]');
      return;
    }

    if (bt === BLOCK_TYPE_DIAGRAM || bt === BLOCK_TYPE_BOARD) {
      lines.push('> [流程图/画板块需在飞书中查看]');
      return;
    }

    if (bt === BLOCK_TYPE_FILE) {
      const tok = block.file?.token;
      const u = tok ? urlByToken.get(tok) : '';
      if (u) lines.push(`![${feishuSafeImageAlt(block.file?.name)}](${u})`);
      else lines.push(`> [文件块${tok ? ` token=${tok}` : ''}]`);
      return;
    }

    if (bt === BLOCK_TYPE_TABLE_CELL) {
      return;
    }

    for (const cid of block.children || []) visit(byId.get(cid), listDepth);
  }

  if (root) {
    visit(root, 0);
  } else {
    const tops = items.filter((b) => b.parent_id === documentId);
    for (const b of tops) visit(b, 0);
  }
  return lines.filter((l) => l != null).join('\n\n').trim();
}

function isRemoteAssetUrl(src) {
  if (!src || typeof src !== 'string') return false;
  const s = src.trim();
  if (!s) return false;
  if (s.startsWith('./assets/') || s.startsWith('assets/')) return false;
  if (/^\/pages\/doc-\d+\/assets\//i.test(s)) return false;
  if (s.startsWith('/prd/')) return false;
  if (s.startsWith('data:')) return false;
  return /^https?:\/\//i.test(s);
}

function guessImageExt(contentType, urlPath) {
  const u = String(urlPath || '').toLowerCase();
  const um = u.match(/\.(png|jpe?g|gif|webp|svg)(?:\?|#|$)/);
  if (um) {
    return um[1] === 'jpeg' ? '.jpg' : `.${um[1]}`;
  }
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('png')) return '.png';
  if (ct.includes('jpeg')) return '.jpg';
  if (ct.includes('gif')) return '.gif';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('svg')) return '.svg';
  return '.bin';
}

async function downloadBufferFromUrl(url, accessToken) {
  const tryOnce = async (withAuth) => {
    const headers = withAuth ? { Authorization: `Bearer ${accessToken}` } : {};
    const res = await fetch(url, { headers, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get('content-type') || '';
    return { buffer: buf, contentType: ct };
  };
  try {
    return await tryOnce(true);
  } catch {
    return await tryOnce(false);
  }
}

async function downloadRemoteToAssetsDir(accessToken, src, assetsDir, urlCache, seqRef) {
  if (urlCache.has(src)) return urlCache.get(src);
  try {
    const { buffer, contentType } = await downloadBufferFromUrl(src, accessToken);
    seqRef.n += 1;
    const ext = guessImageExt(contentType, src);
    const base = `feishu-img-${String(seqRef.n).padStart(3, '0')}${ext}`;
    const dest = path.join(assetsDir, base);
    ensureDir(assetsDir);
    fs.writeFileSync(dest, buffer);
    const rel = `./assets/${base}`;
    urlCache.set(src, rel);
    return rel;
  } catch (error) {
    try {
      const logEntry = `${nowIso()} [feishu-pull-img] src=${src} err=${error?.message || error}\n`;
      fs.appendFileSync(path.join(process.cwd(), '.local', 'feishu-error.log'), logEntry, 'utf8');
    } catch { /* ignore */ }
    urlCache.set(src, src);
    return src;
  }
}

async function rewriteMarkdownRemoteImages(markdown, accessToken, assetsDir, urlCache, seqRef) {
  if (!markdown || typeof markdown !== 'string') return markdown;
  const re = /!\[([^\]]*)]\(([^)]+)\)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(markdown)) !== null) {
    out += markdown.slice(last, m.index);
    const alt = m[1];
    const url = m[2].trim();
    if (isRemoteAssetUrl(url)) {
      const next = await downloadRemoteToAssetsDir(accessToken, url, assetsDir, urlCache, seqRef);
      out += `![${alt}](${next})`;
    } else {
      out += m[0];
    }
    last = m.index + m[0].length;
  }
  out += markdown.slice(last);
  return out;
}

async function localizeRemoteImagesInBlocks(accessToken, blocks, assetsDir, onTick) {
  ensureDir(assetsDir);
  const urlCache = new Map();
  const seqRef = { n: 0 };
  let done = 0;
  const total = Math.max(1, (blocks || []).length);

  for (const block of blocks || []) {
    if (block.type === 'paragraph' && block.content?.type === 'text' && block.content.markdown) {
      block.content.markdown = await rewriteMarkdownRemoteImages(
        block.content.markdown, accessToken, assetsDir, urlCache, seqRef,
      );
    }
    if (block.type === 'paragraph' && block.content?.type === 'image' && isRemoteAssetUrl(block.content.src)) {
      block.content.src = await downloadRemoteToAssetsDir(
        accessToken, block.content.src, assetsDir, urlCache, seqRef,
      );
    }
    if (block.type === 'table' && block.content?.rows) {
      for (const row of block.content.rows) {
        for (const cell of row || []) {
          const elements = Array.isArray(cell?.elements) ? cell.elements
            : cell?.element ? [cell.element] : [];
          for (const el of elements) {
            if (el?.type === 'text' && el.markdown) {
              el.markdown = await rewriteMarkdownRemoteImages(
                el.markdown, accessToken, assetsDir, urlCache, seqRef,
              );
            }
            if (el?.type === 'image' && isRemoteAssetUrl(el.src)) {
              el.src = await downloadRemoteToAssetsDir(
                accessToken, el.src, assetsDir, urlCache, seqRef,
              );
            }
          }
        }
      }
    }
    if (block.type === 'prd-section' && block.content) {
      const c = block.content;
      if (c.designImage && isRemoteAssetUrl(c.designImage)) {
        c.designImage = await downloadRemoteToAssetsDir(
          accessToken, c.designImage, assetsDir, urlCache, seqRef,
        );
      }
      if (c.interactionMarkdown) {
        c.interactionMarkdown = await rewriteMarkdownRemoteImages(
          c.interactionMarkdown, accessToken, assetsDir, urlCache, seqRef,
        );
      }
      if (c.logicMarkdown) {
        c.logicMarkdown = await rewriteMarkdownRemoteImages(
          c.logicMarkdown, accessToken, assetsDir, urlCache, seqRef,
        );
      }
    }
    done += 1;
    const pct = 48 + Math.floor((done / total) * 32);
    onTick?.(pct, `处理图片与资源（${done}/${total}）…`);
  }
}

/**
 * 在 ``` / ~~~ 围栏外，按「行首 ATX 标题」切分为多节，便于逐节 parsePrd：某一节失败则跳过该节。
 */
function splitFeishuRawMarkdownIntoSections(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let buf = [];
  let inFence = false;
  let fenceEndPrefix = '';

  function flush() {
    const s = buf.join('\n').trimEnd();
    if (s) sections.push(s);
    buf = [];
  }

  for (const line of lines) {
    const t = line.trimStart();
    const fenceMatch = t.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const tick = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceEndPrefix = tick.startsWith('`') ? '`' : '~';
      } else if (t.startsWith(fenceEndPrefix.repeat(3))) {
        inFence = false;
        fenceEndPrefix = '';
      }
      buf.push(line);
      continue;
    }
    if (!inFence && /^#{1,7}\s+\S/.test(t) && buf.length > 0) {
      flush();
    }
    buf.push(line);
  }
  flush();
  if (sections.length) return sections;
  const single = String(md || '').trim();
  return single ? [single] : [];
}

function makeSkippedSectionPlaceholderBlock(rawChunk, reason) {
  const max = 12000;
  let body = String(rawChunk || '').replace(/\r\n/g, '\n').trimEnd();
  let truncated = false;
  if (body.length > max) {
    body = body.slice(0, max);
    truncated = true;
  }
  const safeReason = String(reason || '解析失败').replace(/\r|\n/g, ' ').slice(0, 240);
  const md = [
    '> **【飞书拉取：本节已跳过】**',
    `> 原因：${safeReason}`,
    truncated ? '> 原文过长，以下为截断备份，可到飞书对照补写。' : '',
    '',
    '```',
    body,
    '```',
  ].filter(Boolean).join('\n');
  return {
    id: genId(),
    type: 'paragraph',
    content: { type: 'text', markdown: md },
  };
}

/**
 * 逐节解析飞书 raw Markdown；单节抛错或结果为空时插入占位段落，其余节照常。
 */
function parseFeishuRawMdToBlocksResilient(rawMd) {
  const sections = splitFeishuRawMarkdownIntoSections(rawMd);
  let skippedSections = 0;
  const merged = [];
  for (const seg of sections) {
    const t = String(seg || '').trim();
    if (!t) continue;
    let part = [];
    try {
      part = parsePrd(t);
    } catch (err) {
      skippedSections += 1;
      merged.push(makeSkippedSectionPlaceholderBlock(seg, err?.message || String(err)));
      continue;
    }
    if (!part.length) {
      skippedSections += 1;
      merged.push(makeSkippedSectionPlaceholderBlock(seg, '解析结果为空'));
      continue;
    }
    merged.push(...part);
  }
  return { blocks: normalizeLegacyBlocks(merged), skippedSections };
}

function pickUniqueMdPath(docDir, baseTitle) {
  const safe = toSafeDocBaseName(baseTitle) || '飞书导入';
  let name = `${safe}.md`;
  let full = path.join(docDir, name);
  let n = 2;
  while (fs.existsSync(full)) {
    name = `${safe}-${n}.md`;
    full = path.join(docDir, name);
    n += 1;
  }
  return { mdFileName: name, mdFilePath: full, displayTitle: path.basename(name, '.md') };
}

async function runPullJob(state, config, job) {
  const { docUrl } = job.payload;
  try {
    updateJob(job, {
      status: 'running',
      phase: 'auth',
      percent: 4,
      message: '校验飞书授权…',
    });
    const auth = await ensureValidAccessToken(state, config);
    const accessToken = auth.accessToken;

    updateJob(job, {
      phase: 'resolve',
      percent: 12,
      message: '解析目标文档…',
    });
    const resolved = await resolveDocumentFromUrl(accessToken, docUrl);

    updateJob(job, {
      phase: 'fetch',
      percent: 22,
      message: '拉取飞书文档块（含图片与标题结构）…',
    });
    let rawMd = await fetchDocxRichMarkdownFromBlocks(state, accessToken, resolved.documentId);
    if (!String(rawMd).trim()) {
      updateJob(job, {
        message: '结构化拉取为空，回退至纯文本接口…',
      });
      rawMd = await fetchDocxRawContent(state, accessToken, resolved.documentId);
    }
    if (!String(rawMd).trim()) {
      throw new Error('飞书文档正文为空（文档块与 raw_content 均无内容）');
    }

    updateJob(job, {
      phase: 'parse',
      percent: 34,
      message: '解析为 PRD 块结构（按节容错）…',
    });
    const { blocks: parsedBlocks, skippedSections } = parseFeishuRawMdToBlocksResilient(rawMd);
    let blocks = expandParagraphBlocksOnBlankLines(parsedBlocks);
    if (!blocks.length) {
      throw new Error('解析结果为空：请确认文档含标题或段落等可读内容');
    }

    const slug = getNextDocSlug(state.pagesDir);
    const docDir = path.join(state.pagesDir, slug);
    const assetsDir = path.join(docDir, 'assets');
    ensureDir(assetsDir);

    updateJob(job, {
      phase: 'images',
      percent: 48,
      message: '下载远程图片到 ./assets/…',
    });
    await localizeRemoteImagesInBlocks(accessToken, blocks, assetsDir, (pct, msg) => {
      updateJob(job, { percent: pct, message: msg });
    });

    const docTitle = resolved.document?.title || '飞书导入';
    const { mdFileName, mdFilePath, displayTitle } = pickUniqueMdPath(docDir, docTitle);

    updateJob(job, {
      phase: 'write',
      percent: 88,
      message: '写入新文档目录…',
    });
    ensureDir(docDir);
    const mdText = serializePrd(blocks);
    fs.writeFileSync(mdFilePath, mdText, 'utf8');
    fs.writeFileSync(mdFileToMetaPath(mdFilePath), '{}\n', 'utf8');
    fs.writeFileSync(mdFileToAnnotationsPath(mdFilePath), '{}\n', 'utf8');
    writeActiveDocSlug(state.pagesDir, state.activeDocFile, slug);
    try {
      state.afterPullComplete?.();
    } catch { /* ignore */ }

    updateJob(job, {
      status: 'succeeded',
      phase: 'completed',
      percent: 100,
      message: skippedSections > 0
        ? `拉取完成（已跳过 ${skippedSections} 节无法按规则解析的内容）`
        : '拉取完成',
      result: {
        slug,
        title: displayTitle,
        mdPath: `/pages/${slug}/${mdFileName}`,
        documentId: resolved.documentId,
        sourceUrl: docUrl,
        skippedSections,
      },
    });
  } catch (error) {
    const detail = error?.payload ? ` [code=${error.code}]` : '';
    updateJob(job, {
      status: 'failed',
      phase: 'failed',
      percent: job.percent || 0,
      message: '拉取失败',
      error: (error?.message || String(error)) + detail,
    });
  }
}

export function createFeishuSyncApi({ rootDir, publicDir, afterPullComplete } = {}) {
  const state = createServerState({ rootDir, publicDir, afterPullComplete });

  return {
    matches(pathname) {
      return pathname.startsWith('/__prd__/feishu/');
    },

    async handle(req, res) {
      cleanupPendingStates(state);
      cleanupJobs(state);
      const pathname = decodePathname(req.url);
      const config = buildFeishuConfig();

      if (pathname === FEISHU_AUTH_STATUS_API && req.method === 'GET') {
        const auth = loadStoredAuth(state);
        sendJson(res, 200, { ok: true, ...buildAuthStatusPayload(config, auth) });
        return;
      }

      if (pathname === FEISHU_AUTH_START_API && req.method === 'GET') {
        if (!config.configured) {
          sendJson(res, 400, {
            ok: false,
            error: '飞书环境变量未配置，请先提供 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_BASE_URL',
          });
          return;
        }
        const stateToken = crypto.randomUUID();
        state.pendingAuthStates.set(stateToken, Date.now());
        const authUrl = new URL(FEISHU_AUTHORIZE_URL);
        authUrl.searchParams.set('client_id', config.appId);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('redirect_uri', config.redirectUri);
        authUrl.searchParams.set('scope', config.scopes.join(' '));
        authUrl.searchParams.set('state', stateToken);
        authUrl.searchParams.set('prompt', 'consent');
        redirect(res, authUrl.toString());
        return;
      }

      if (pathname === FEISHU_AUTH_CALLBACK_API && req.method === 'GET') {
        const url = new URL(req.url, config.baseUrl);
        const error = url.searchParams.get('error');
        const code = url.searchParams.get('code');
        const stateToken = url.searchParams.get('state');

        if (!stateToken || !state.pendingAuthStates.has(stateToken)) {
          redirect(res, buildCallbackRedirect(config.baseUrl, {
            feishuAuth: 'error',
            feishuMessage: '授权 state 校验失败',
          }));
          return;
        }
        state.pendingAuthStates.delete(stateToken);

        if (error) {
          redirect(res, buildCallbackRedirect(config.baseUrl, {
            feishuAuth: 'error',
            feishuMessage: error === 'access_denied' ? '你已取消飞书授权' : error,
          }));
          return;
        }
        if (!code) {
          redirect(res, buildCallbackRedirect(config.baseUrl, {
            feishuAuth: 'error',
            feishuMessage: '缺少授权码 code',
          }));
          return;
        }

        try {
          const tokenPayload = await exchangeOAuthToken(config, {
            grant_type: 'authorization_code',
            client_id: config.appId,
            client_secret: config.appSecret,
            code,
            redirect_uri: config.redirectUri,
          });
          const auth = await persistTokenGrant(state, config, tokenPayload);
          redirect(res, buildCallbackRedirect(config.baseUrl, {
            feishuAuth: 'success',
            feishuUser: auth?.user?.name || '飞书用户',
          }));
        } catch (exchangeError) {
          redirect(res, buildCallbackRedirect(config.baseUrl, {
            feishuAuth: 'error',
            feishuMessage: exchangeError?.message || '飞书授权失败',
          }));
        }
        return;
      }

      if (pathname === FEISHU_AUTH_LOGOUT_API && req.method === 'POST') {
        clearStoredAuth(state);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === FEISHU_SYNC_START_API && req.method === 'POST') {
        try {
          await ensureValidAccessToken(state, config);
          const body = await readJsonBody(req);
          const docUrl = String(body?.docUrl || '').trim();
          let blocks = Array.isArray(body?.blocks) ? body.blocks : null;

          // 如果前端没传 blocks，尝试根据 slug 从本地 md 文件自动解析
          if (!blocks && body?.slug) {
            const slug = String(body.slug).replace(/[^a-z0-9_-]/gi, '');
            const slugDir = path.join(state.pagesDir, slug);
            if (fs.existsSync(slugDir)) {
              const mdFiles = fs.readdirSync(slugDir).filter(f => f.endsWith('.md'));
              if (mdFiles.length > 0) {
                const mdText = fs.readFileSync(path.join(slugDir, mdFiles[0]), 'utf-8');
                blocks = expandParagraphBlocksOnBlankLines(normalizeLegacyBlocks(parsePrd(mdText)));
              }
            }
          }

          if (!docUrl) {
            sendJson(res, 400, { ok: false, error: '缺少目标飞书文档链接' });
            return;
          }
          if (!blocks) {
            sendJson(res, 400, { ok: false, error: '缺少 PRD blocks 数据（未传 blocks 且 slug 对应的 md 文件不存在）' });
            return;
          }
          const job = createJob(state, {
            docUrl,
            blocks,
            sourceSlug: String(body?.sourceSlug || body?.slug || ''),
            sourceTitle: String(body?.sourceTitle || ''),
          });
          void runSyncJob(state, job).catch((error) => {
            const detail = error?.payload ? ` [code=${error.code} payload=${JSON.stringify(error.payload).slice(0, 400)}]` : '';
            updateJob(job, {
              status: 'failed',
              phase: 'failed',
              percent: job.percent || 0,
              message: '同步失败',
              error: (error?.message || String(error)) + detail,
            });
          });
          sendJson(res, 200, { ok: true, jobId: job.id });
        } catch (error) {
          sendJson(res, 401, { ok: false, error: error?.message || '请先完成飞书授权' });
        }
        return;
      }

      if (pathname.startsWith(FEISHU_SYNC_JOB_API_PREFIX) && req.method === 'GET') {
        const jobId = pathname.slice(FEISHU_SYNC_JOB_API_PREFIX.length);
        const job = state.jobs.get(jobId);
        if (!job) {
          sendJson(res, 404, { ok: false, error: '同步任务不存在或已过期' });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          job: {
            id: job.id,
            status: job.status,
            phase: job.phase,
            percent: job.percent,
            message: job.message,
            error: job.error,
            result: job.result,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        });
        return;
      }

      if (pathname === FEISHU_PULL_START_API && req.method === 'POST') {
        try {
          await ensureValidAccessToken(state, config);
          const body = await readJsonBody(req);
          const pullDocUrl = String(body?.docUrl || '').trim();
          if (!pullDocUrl) {
            sendJson(res, 400, { ok: false, error: '缺少飞书文档链接' });
            return;
          }
          const job = createJob(state, {
            kind: 'pull',
            docUrl: pullDocUrl,
          });
          void runPullJob(state, config, job).catch((error) => {
            const detail = error?.payload ? ` [code=${error.code}]` : '';
            updateJob(job, {
              status: 'failed',
              phase: 'failed',
              percent: job.percent || 0,
              message: '拉取失败',
              error: (error?.message || String(error)) + detail,
            });
          });
          sendJson(res, 200, { ok: true, jobId: job.id });
        } catch (error) {
          sendJson(res, 401, { ok: false, error: error?.message || '请先完成飞书授权' });
        }
        return;
      }

      if (pathname.startsWith(FEISHU_PULL_JOB_API_PREFIX) && req.method === 'GET') {
        const jobId = pathname.slice(FEISHU_PULL_JOB_API_PREFIX.length);
        const job = state.jobs.get(jobId);
        if (!job) {
          sendJson(res, 404, { ok: false, error: '拉取任务不存在或已过期' });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          job: {
            id: job.id,
            status: job.status,
            phase: job.phase,
            percent: job.percent,
            message: job.message,
            error: job.error,
            result: job.result,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: '未找到飞书同步接口' });
    },
  };
}

/**
 * CLI / 脚本用：把 Markdown 解析为 PRD blocks 后追加到已有飞书文档末尾（不覆盖原文）。
 * 依赖 .env.local 的 FEISHU_APP_ID / FEISHU_APP_SECRET，以及 .local/feishu-auth.json。
 */
export async function appendMarkdownToFeishuDocument({
  rootDir,
  docUrl,
  markdown,
  prefaceBlocks = null,
  onProgress = null,
} = {}) {
  if (!rootDir) throw new Error('缺少 rootDir');
  if (!docUrl) throw new Error('缺少 docUrl');
  const md = String(markdown || '');
  if (!md.trim()) throw new Error('Markdown 为空');

  const state = createServerState({
    rootDir,
    publicDir: path.join(rootDir, 'public'),
  });
  const config = buildFeishuConfig();
  if (!config.configured) {
    throw new Error('飞书环境变量未配置：需要 FEISHU_APP_ID / FEISHU_APP_SECRET');
  }

  const auth = await ensureValidAccessToken(state, config);
  const resolved = await resolveDocumentFromUrl(auth.accessToken, docUrl);
  const parsed = expandParagraphBlocksOnBlankLines(normalizeLegacyBlocks(parsePrd(md)));
  const blocks = [
    ...(Array.isArray(prefaceBlocks) ? prefaceBlocks : []),
    ...parsed,
  ];
  if (!blocks.length) throw new Error('解析后没有任何可写入块');

  const report = typeof onProgress === 'function'
    ? onProgress
    : (delta, message) => {
      if (message) console.log(`[feishu-append] ${message}`);
    };

  const createdIds = await writeBlocksToDocument(
    state,
    auth.accessToken,
    resolved.documentId,
    blocks,
    report,
    undefined,
  );

  return {
    documentId: resolved.documentId,
    documentTitle: resolved.document?.title || '',
    blockCount: blocks.length,
    createdRootBlockCount: createdIds.length,
    targetUrl: docUrl,
  };
}
