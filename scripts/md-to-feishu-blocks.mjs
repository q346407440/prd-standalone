/**
 * 把普通 Markdown 收成飞书同步用的 PRD blocks（标题/段/表/mermaid）。
 * 用法：node scripts/md-to-feishu-blocks.mjs <md路径> > blocks.json
 */
import fs from 'fs';

const mdPath = process.argv[2];
if (!mdPath) {
  console.error('用法: node scripts/md-to-feishu-blocks.mjs <md>');
  process.exit(1);
}

let id = 0;
const genId = () => `blk-${Date.now()}-${++id}`;

function parseGfmTable(text) {
  const lines = text
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const splitRow = (line) =>
    line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
  const header = splitRow(lines[0]);
  const sep = lines[1];
  if (!/^\|?[\s:\-|]+$/.test(sep)) return null;
  const rows = lines.slice(2).map(splitRow);
  return { headers: header, rows };
}

function flushParagraph(buf, blocks) {
  const text = buf.join('\n').trim();
  buf.length = 0;
  if (!text) return;
  blocks.push({
    id: genId(),
    type: 'paragraph',
    content: { type: 'text', markdown: text },
  });
}

function pushTable(tableText, blocks) {
  const table = parseGfmTable(tableText);
  if (!table) {
    blocks.push({
      id: genId(),
      type: 'paragraph',
      content: { type: 'text', markdown: tableText },
    });
    return;
  }
  blocks.push({
    id: genId(),
    type: 'table',
    content: {
      type: 'table',
      headers: table.headers,
      rows: table.rows.map((r) =>
        r.map((cell) => ({ elements: [{ type: 'text', markdown: cell }] })),
      ),
    },
  });
}

const lines = fs.readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
const blocks = [];
const buf = [];
let i = 0;
while (i < lines.length) {
  const line = lines[i];
  const fence = line.match(/^```(\w*)\s*$/);
  if (fence) {
    flushParagraph(buf, blocks);
    const lang = fence[1] || '';
    const code = [];
    i += 1;
    while (i < lines.length && !/^```\s*$/.test(lines[i])) {
      code.push(lines[i]);
      i += 1;
    }
    const body = code.join('\n');
    if (lang === 'mermaid') {
      blocks.push({
        id: genId(),
        type: 'mermaid',
        content: { type: 'mermaid', code: body },
      });
    } else {
      blocks.push({
        id: genId(),
        type: 'paragraph',
        content: {
          type: 'text',
          markdown: '```' + lang + '\n' + body + '\n```',
        },
      });
    }
    i += 1;
    continue;
  }
  const h = line.match(/^(#{1,4})\s+(.+)$/);
  if (h) {
    flushParagraph(buf, blocks);
    const level = h[1].length;
    const type = level === 1 ? 'h1' : level === 2 ? 'h2' : level === 3 ? 'h3' : 'h4';
    blocks.push({
      id: genId(),
      type,
      content: { type: 'text', markdown: h[2].trim() },
    });
    i += 1;
    continue;
  }
  if (/^---\s*$/.test(line)) {
    flushParagraph(buf, blocks);
    blocks.push({ id: genId(), type: 'divider', content: { type: 'divider' } });
    i += 1;
    continue;
  }
  if (/^\s*\|/.test(line)) {
    flushParagraph(buf, blocks);
    const tableLines = [];
    while (i < lines.length && /^\s*\|/.test(lines[i])) {
      tableLines.push(lines[i].trim());
      i += 1;
    }
    pushTable(tableLines.join('\n'), blocks);
    continue;
  }
  buf.push(line);
  i += 1;
}
flushParagraph(buf, blocks);

process.stdout.write(JSON.stringify(blocks));
