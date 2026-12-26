/**
 * 把本地 Markdown 追加到已有飞书 docx 末尾（保留原文，使用 PRD 站飞书 OAuth）。
 *
 * 用法：
 *   node scripts/feishu-append-md.mjs "<飞书文档URL>" "<本地.md路径>"
 *
 * 依赖：
 *   .env.local 的 FEISHU_APP_ID / FEISHU_APP_SECRET
 *   .local/feishu-auth.json（编辑器「连接飞书」写入）
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { appendMarkdownToFeishuDocument } from '../feishu-sync-server.js';
import { genId } from '../src/features/prd/editor/prd-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function loadEnvLocal() {
  const p = path.join(ROOT, '.env.local');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (process.env[k] == null || process.env[k] === '') process.env[k] = v;
  }
}

function usage() {
  console.error('用法: node scripts/feishu-append-md.mjs "<飞书文档URL>" "<本地.md路径>"');
  process.exit(1);
}

async function main() {
  loadEnvLocal();
  const docUrl = String(process.argv[2] || '').trim();
  const mdPathArg = String(process.argv[3] || '').trim();
  if (!docUrl || !mdPathArg) usage();

  const mdPath = path.isAbsolute(mdPathArg) ? mdPathArg : path.resolve(process.cwd(), mdPathArg);
  if (!fs.existsSync(mdPath)) {
    throw new Error(`Markdown 文件不存在: ${mdPath}`);
  }

  const markdown = fs.readFileSync(mdPath, 'utf8');
  const fileLabel = path.basename(mdPath).replace(/%[0-9A-Fa-f]{2}/g, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });

  const prefaceBlocks = [
    { id: genId(), type: 'divider', content: { type: 'divider' } },
    {
      id: genId(),
      type: 'h2',
      content: { type: 'text', markdown: '附录：Facebook 重复回访分析框架 V3.1' },
    },
    {
      id: genId(),
      type: 'paragraph',
      content: {
        type: 'text',
        markdown: `以下内容由本地文档追加同步（源文件：\`${fileLabel}\`）。`,
      },
    },
  ];

  console.log(`[feishu-append] 目标: ${docUrl}`);
  console.log(`[feishu-append] 源文件: ${mdPath}`);
  console.log('[feishu-append] 开始追加…');

  const started = Date.now();
  let lastLog = 0;
  const result = await appendMarkdownToFeishuDocument({
    rootDir: ROOT,
    docUrl,
    markdown,
    prefaceBlocks,
    onProgress(delta, message) {
      const now = Date.now();
      if (message && now - lastLog > 1500) {
        console.log(`[feishu-append] ${message}`);
        lastLog = now;
      }
    },
  });

  console.log(`[feishu-append] 完成，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error('[feishu-append] 失败:', err?.message || err);
  if (err?.payload) console.error(JSON.stringify(err.payload).slice(0, 800));
  process.exit(1);
});
