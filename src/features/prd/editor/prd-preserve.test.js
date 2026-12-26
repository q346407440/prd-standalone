import { describe, expect, it } from 'vitest';
import { loadPrdBlocks, serializePrdPreserving } from './prd-preserve.js';
import { serializePrd } from './prd-writer.js';

const edit = (md, change) => {
  const blocks = loadPrdBlocks(md);
  change(blocks);
  return serializePrdPreserving(md, blocks);
};

const CELL_TABLE = [
  '<!-- block:table cols="设计/原型稿,交互,逻辑" -->',
  '<!-- cell:r1:设计/原型稿 -->',
  '![图](./assets/a.png)',
  '',
  '图下面的说明',
  '<!-- cell:r1:交互 -->',
  '',
  '前端一',
  '',
  '<!-- cell:r1:逻辑 -->',
  '后端一',
  '<!-- cell:r2:设计/原型稿 -->',
  '<!-- cell:r2:交互 -->',
  '前端二',
  '<!-- cell:r2:逻辑 -->',
  '后端二',
  '<!-- /block:table -->',
].join('\n');

const DOC = `# 标题\n\n\n正文 a_b 文件  \n第二行\n\n* 一  \n* 二  \n* 三\n\n${CELL_TABLE}\n\n| 甲 | 乙 |\n|:--|--:|\n| 1 | 2 |\n| 3 | 4 |\n\n结尾\n`;

describe('serializePrdPreserving', () => {
  it('没改过，原样写回（连空行、行尾空格、列名写法都不变）', () => {
    expect(serializePrdPreserving(DOC, loadPrdBlocks(DOC))).toBe(DOC);
  });

  it('改一个格子，只有那个格子变', () => {
    const out = edit(DOC, (b) => {
      b.find((x) => x.type === 'table').content.rows[0][1].elements[0].markdown = '前端改';
    });
    expect(out).toBe(DOC.replace('前端一', '前端改'));
  });

  it('改一段正文，只有那段变', () => {
    const out = edit(DOC, (b) => { b[b.length - 1].content.markdown = '新结尾'; });
    expect(out).toBe(DOC.replace('结尾\n', '新结尾\n'));
  });

  it('改列表里的一项，别的项不动', () => {
    const out = edit(DOC, (b) => { b.find((x) => x.content.markdown === '* 二').content.markdown = '* 贰'; });
    expect(out).toBe(DOC.replace('* 二  ', '* 贰'));
  });

  it('管道表改一格，还是管道表，只变那一行', () => {
    const out = edit(DOC, (b) => {
      b.filter((x) => x.type === 'table')[1].content.rows[1][0].elements[0].markdown = '3|改';
    });
    expect(out).toBe(DOC.replace('| 3 | 4 |', '| 3\\|改 | 4 |'));
  });

  it('删一行，后面的行只改行号', () => {
    const out = edit(DOC, (b) => { b.find((x) => x.type === 'table').content.rows.shift(); });
    expect(out).toContain('<!-- cell:r1:交互 -->\n前端二\n<!-- cell:r1:逻辑 -->\n后端二');
    expect(out).not.toContain('cell:r2');
    expect(out).toContain('正文 a_b 文件  \n第二行');
  });

  it('增删块，其余不动', () => {
    const removed = edit(DOC, (b) => { b.splice(b.length - 1, 1); });
    expect(DOC.startsWith(removed.trimEnd())).toBe(true);
    const added = edit(DOC, (b) => {
      b.splice(1, 0, { id: 'new', type: 'paragraph', content: { type: 'text', markdown: '新段' } });
    });
    expect(added).toContain('新段');
    expect(added.replace('新段\n\n', '').replace(/\n{2,}/g, '\n\n')).toBe(DOC.replace(/\n{2,}/g, '\n\n'));
  });
});

describe('以前保存会改坏的内容', () => {
  it('图和下面的文字各占一段，不挤成一行', () => {
    expect(serializePrd(loadPrdBlocks(CELL_TABLE))).toContain('![图](./assets/a.png)\n\n图下面的说明');
  });

  it('原本就在同一行的图和文字，还在同一行', () => {
    const md = '<!-- block:table cols="甲" -->\n<!-- cell:r1:甲 -->\n点![图](./assets/a.png)打开\n<!-- /block:table -->\n';
    expect(serializePrd(loadPrdBlocks(md))).toBe(md);
  });

  it('表头有空列，那一列不会丢', () => {
    const out = serializePrd(loadPrdBlocks('|  | 甲 |\n| --- | --- |\n| 行名 | 1 |\n'));
    expect(out).toContain('行名');
    expect(loadPrdBlocks(out)[0].content.rows[0]).toHaveLength(2);
  });
});
