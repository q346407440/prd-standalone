/**
 * 保存时只改动过的那块，其余照原文写回。
 *
 * 原文按「一个 block 注释块 / 一段空行隔开的正文」切成小段，每段的写法原样留着。
 * 新的 Block[] 跟原文逐块对：没变的用原文；表格变了，只换变了的格子（管道表只换变了的行）；其它变了的块重新生成。
 * 最后把结果再解析一遍，和应有的内容对不上，就退回整篇重新生成，宁可多改几行也不丢内容。
 */

import { parsePrd } from './prd-parser.js';
import {
  serializePrd,
  serializeBlock,
  serializeCellContent,
  serializeGfmTable,
  glueBetweenPrdBlocks,
  stripInvalidTightJoinFlags,
} from './prd-writer.js';
import { expandParagraphBlocksOnBlankLines, normalizeLegacyBlocks } from './prd-block-operations.js';
import { BLOCK_OPENING_LINE_RE, BLOCK_END_LINE_RE, isIslandBlockType } from './prd-island-block-markers.js';
import { normalizePrdMdForLoad } from './prd-md-normalize.js';
import { alignToBase } from './prd-lcs.js';

const STRUCTURED = new Set(['table', 'mermaid', 'mindmap', 'divider', 'prd-section', 'link-list']);
const LEGACY_SECTIONS_MARKER = '<!-- prd:sections -->';
const CELL_MARKER_RE = /^<!--\s*cell:r(\d+):(.+?)\s*-->$/;

// ─── 原文切段 ────────────────────────────────────────────────────────────────

/** 切成 [{ raw, gap }]：gap 是这段前面的空行（原样）。所有 gap + raw 依次拼起来就是原文，末尾剩的在 tail。 */
export function splitRawChunks(md) {
  const lines = md.split('\n');
  const chunks = [];
  let gapStart = 0;
  let i = 0;
  const textOf = (from, to) => lines.slice(from, to).join('\n');
  const push = (from, to) => {
    chunks.push({ gap: from > gapStart ? `${textOf(gapStart, from)}\n` : '', raw: textOf(from, to) });
    gapStart = to;
  };
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!lines[i]) { i += 1; continue; }
    const open = trimmed.match(BLOCK_OPENING_LINE_RE);
    const start = i;
    i += 1;
    if (open && STRUCTURED.has(open[1])) {
      const type = open[1];
      while (i < lines.length) {
        const t = lines[i].trim();
        const end = t.match(BLOCK_END_LINE_RE);
        if (end && isIslandBlockType(type) && end[1] === type) { i += 1; break; }
        const nextOpen = t.match(BLOCK_OPENING_LINE_RE);
        if (nextOpen && STRUCTURED.has(nextOpen[1])) break;
        if (type === 'divider' && t !== '---' && t !== '') break;
        i += 1;
      }
      let to = i;
      while (to > start + 1 && !lines[to - 1].trim()) to -= 1;
      push(start, to);
      i = to;
      continue;
    }
    while (i < lines.length && lines[i]) {
      const nextOpen = lines[i].trim().match(BLOCK_OPENING_LINE_RE);
      if (nextOpen && STRUCTURED.has(nextOpen[1])) break;
      i += 1;
    }
    push(start, i);
  }
  return { chunks, tail: gapStart < lines.length ? `${chunks.length ? '\n' : ''}${textOf(gapStart, lines.length)}` : '' };
}

/** 读进编辑器时走的同一套解析 */
export function loadPrdBlocks(md) {
  return expandParagraphBlocksOnBlankLines(normalizeLegacyBlocks(parsePrd(md)));
}

/** 一段原文 → 它的块（内容没变就不重复解析；保存很频繁，没有这层打字会卡） */
const CHUNK_CACHE_LIMIT = 4000;
const chunkCache = new Map();
function blocksOfChunk(raw) {
  const hit = chunkCache.get(raw);
  if (hit) return hit;
  const parsed = loadPrdBlocks(raw).map((block) => ({ block, text: serializeBlock(block) }));
  if (chunkCache.size >= CHUNK_CACHE_LIMIT) chunkCache.clear();
  chunkCache.set(raw, parsed);
  return parsed;
}

const canonicalTexts = (md) => splitRawChunks(md).chunks.flatMap((c) => blocksOfChunk(c.raw).map((b) => b.text));
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** expected 每一项是几种可接受的写法，依次对上 got 才算内容没变 */
function matchesExpected(got, expected) {
  let at = 0;
  return expected.every((options) => {
    const hit = options.find((texts) => sameList(got.slice(at, at + texts.length), texts));
    if (hit) at += hit.length;
    return Boolean(hit);
  }) && at === got.length;
}

// ─── 表格：只换变了的格子 ────────────────────────────────────────────────────

const rowTexts = (rows) => (rows || []).map((row) => (row || []).map(serializeCellContent));
const sameHeaders = (a, b) => sameList(a || [], b || []);

/** 单元格格式 → { open, rows: Map(行号 → Map(第几列 → { marker, body })), close } */
function splitCellTable(raw, headerCount) {
  const lines = raw.split('\n');
  const names = (lines[0].match(/cols="([^"]+)"/)?.[1] || '').split(',').map((c) => c.trim()).filter(Boolean);
  if (names.length !== headerCount) return null;
  const rows = new Map();
  let current = null;
  let close = null;
  let fenced = false;
  for (const line of lines.slice(1)) {
    const t = line.trim();
    if (!fenced && BLOCK_END_LINE_RE.test(t)) { close = line; continue; }
    const marker = fenced ? null : t.match(CELL_MARKER_RE);
    if (marker) {
      const row = Number(marker[1]);
      const col = names.indexOf(marker[2]);
      if (col < 0 || rows.get(row)?.has(col)) return null;
      if (!rows.has(row)) rows.set(row, new Map());
      current = { name: marker[2], body: [] };
      rows.get(row).set(col, current);
      continue;
    }
    if (/^```/.test(t)) fenced = !fenced;
    if (current) current.body.push(line);
    else if (t) return null;
  }
  return { open: lines[0], rows, close, names };
}

function patchCellTable(raw, baseContent, nextContent) {
  const parts = splitCellTable(raw, nextContent.headers.length);
  if (!parts) return null;
  const baseRows = rowTexts(baseContent.rows);
  const nextRows = rowTexts(nextContent.rows);
  const align = alignToBase(baseRows.map((r) => r.join('\u0000')), nextRows.map((r) => r.join('\u0000')));
  const out = [parts.open];
  nextRows.forEach((cells, ri) => {
    const from = align[ri].baseIndex;
    const rawRow = from >= 0 ? parts.rows.get(from + 1) : null;
    cells.forEach((text, ci) => {
      const old = rawRow?.get(ci);
      if (rawRow && !old && !text) return;
      out.push(`<!-- cell:r${ri + 1}:${parts.names[ci]} -->`);
      if (old && baseRows[from][ci] === text) {
        out.push(...old.body);
        return;
      }
      const body = old?.body || [];
      let lead = 0;
      while (lead < body.length && !body[lead].trim()) lead += 1;
      let trail = body.length;
      while (trail > lead && !body[trail - 1].trim()) trail -= 1;
      out.push(...body.slice(0, lead));
      if (text) out.push(text);
      out.push(...body.slice(trail));
    });
  });
  if (parts.close != null) out.push(parts.close);
  return out.join('\n');
}

function patchPipeTable(raw, baseContent, nextContent) {
  const lines = raw.split('\n');
  const first = lines.findIndex((l) => l.trim().startsWith('|'));
  if (first < 0) return null;
  const isRow = (l) => l.trim().startsWith('|');
  let end = first;
  while (end < lines.length && isRow(lines[end])) end += 1;
  const rawRows = lines.slice(first + 2, end);
  if (rawRows.length !== (baseContent.rows || []).length || lines.slice(end).some(isRow)) return null;
  const key = (rows) => rowTexts(rows).map((r) => r.join('\u0000'));
  const align = alignToBase(key(baseContent.rows), key(nextContent.rows));
  const rows = nextContent.rows.map((row, ri) => (align[ri].same
    ? rawRows[align[ri].baseIndex]
    : serializeGfmTable(nextContent.headers, [row]).split('\n').slice(2).join('\n')));
  return [...lines.slice(0, first + 2), ...rows, ...lines.slice(end)].join('\n');
}

function patchTable(raw, baseContent, nextContent, canonical) {
  if (!sameHeaders(baseContent.headers, nextContent.headers)) return canonical;
  const patched = raw.split('\n').some((l) => CELL_MARKER_RE.test(l.trim()))
    ? patchCellTable(raw, baseContent, nextContent)
    : patchPipeTable(raw, baseContent, nextContent);
  if (patched == null) return canonical;
  const got = canonicalTexts(patched);
  return matchesExpected(got, [[[canonical], canonicalTexts(canonical)]]) ? patched : canonical;
}

// ─── 主入口 ──────────────────────────────────────────────────────────────────

/**
 * @param {string} baseMd 这批块读进来时的原文
 * @param {object[]} blocks 现在的块
 */
export function serializePrdPreserving(baseMd, blocks) {
  const canonical = serializePrd(blocks);
  if (!baseMd || baseMd.includes(LEGACY_SECTIONS_MARKER)) return canonical;

  const { chunks, tail } = splitRawChunks(normalizePrdMdForLoad(baseMd));
  const base = [];
  chunks.forEach((chunk, c) => {
    const items = blocksOfChunk(chunk.raw);
    const lines = chunk.raw.split('\n');
    const onePerLine = items.length > 1 && lines.length === items.length
      && items.every((item, k) => sameList(blocksOfChunk(lines[k]).map((b) => b.text.trim()), [item.text.trim()]));
    items.forEach((item, k) => base.push({ ...item, line: onePerLine ? lines[k] : null, chunk: c, first: k === 0, last: k === items.length - 1, size: items.length }));
  });
  const list = stripInvalidTightJoinFlags(blocks || []);
  if (!base.length || !list.length) return canonical;

  const texts = list.map(serializeBlock);
  const align = alignToBase(base.map((b) => b.text), texts);

  let out = '';
  const expected = [];
  let prev = null; // { baseIndex, same }：上一块对应原文的哪一块
  for (let j = 0; j < list.length;) {
    const { baseIndex, same } = align[j];
    const origin = baseIndex >= 0 ? base[baseIndex] : null;
    let piece = texts[j];
    let step = 1;
    if (origin) {
      const whole = same && origin.first
        && Array.from({ length: origin.size }, (_, k) => align[j + k])
          .every((a, k) => a?.same && a.baseIndex === baseIndex + k);
      if (whole) {
        piece = chunks[origin.chunk].raw;
        step = origin.size;
      } else if (same && origin.line != null) {
        piece = origin.line;
      } else if (origin.size === 1 && list[j].type === 'table' && origin.block.type === 'table') {
        piece = patchTable(chunks[origin.chunk].raw, origin.block.content, list[j].content, texts[j]);
      }
    }
    expected.push([texts.slice(j, j + step), canonicalTexts(piece)]);

    if (j === 0) {
      out = baseIndex === 0 ? chunks[0].gap : '';
    } else {
      const glue = glueBetweenPrdBlocks(list, j);
      const adjacent = origin && prev.baseIndex >= 0 && prev.baseIndex + 1 === baseIndex;
      const rawGlue = adjacent ? `\n${origin.first ? chunks[origin.chunk].gap : ''}` : null;
      const keep = rawGlue != null && ((same && prev.same) || rawGlue !== '\n' || glue === '\n');
      out += keep ? rawGlue : glue;
    }
    out += piece;
    prev = align[j + step - 1];
    j += step;
  }
  out += prev.baseIndex === base.length - 1 ? tail : '\n';

  return matchesExpected(canonicalTexts(out), expected) ? out : canonical;
}
