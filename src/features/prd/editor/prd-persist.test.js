import { describe, expect, it } from 'vitest';
import { createDocSession, saveDocSession } from './prd-persist.js';
import { loadPrdBlocks } from './prd-preserve.js';

const MD = '# 标题\n\n第一段\n\n![图](./assets/a.png)\n\n第二段\n';

function setup(disk = MD) {
  const log = { disk, saved: [], deleted: [], kept: [] };
  const api = {
    fetchMd: async () => log.disk,
    saveMd: async (text, slug) => { log.disk = text; log.saved.push(slug); },
    deleteImage: async (p) => { log.deleted.push(p); },
    keepConflictCopy: async (slug, text) => { log.kept.push(text); },
  };
  return { log, api, session: createDocSession({ slug: 'doc-900', mdPath: '/x.md', md: MD }) };
}

const changed = (from, to) => {
  const blocks = loadPrdBlocks(MD);
  blocks.find((b) => b.content.markdown === from).content.markdown = to;
  return blocks;
};

describe('saveDocSession', () => {
  it('没改就不写', async () => {
    const { log, api, session } = setup();
    expect(await saveDocSession(session, loadPrdBlocks(MD), api)).toMatchObject({ written: false });
    expect(log.saved).toEqual([]);
  });

  it('别人同时改了别处，两边都在，并提示页面要重新载入', async () => {
    const { log, api, session } = setup(MD.replace('第二段', '第二段（别人改）'));
    const result = await saveDocSession(session, changed('第一段', '第一段（我改）'), api);
    expect(result).toEqual({ written: true, external: true, conflicts: 0 });
    expect(log.disk).toBe('# 标题\n\n第一段（我改）\n\n![图](./assets/a.png)\n\n第二段（别人改）\n');
  });

  it('接着再存一次，别人的改动还在', async () => {
    const { log, api, session } = setup(MD.replace('第二段', '第二段（别人改）'));
    await saveDocSession(session, changed('第一段', '一'), api);
    await saveDocSession(session, changed('第一段', '一二'), api);
    expect(log.disk).toBe('# 标题\n\n一二\n\n![图](./assets/a.png)\n\n第二段（别人改）\n');
  });

  it('改了同一处，留页面上的，把别人的那份另存', async () => {
    const theirs = MD.replace('第一段', '别人');
    const { log, api, session } = setup(theirs);
    expect((await saveDocSession(session, changed('第一段', '我'), api)).conflicts).toBe(1);
    expect(log.kept).toEqual([theirs]);
    expect(log.disk).toContain('我');
  });

  it('删了图才删图片文件；别人又用到的不删', async () => {
    const withoutImage = () => loadPrdBlocks(MD).filter((b) => b.content.type !== 'image');
    const a = setup();
    await saveDocSession(a.session, withoutImage(), a.api);
    expect(a.log.deleted).toEqual(['./assets/a.png']);
    const b = setup(`${MD}\n再放一次 ![图](./assets/a.png)\n`);
    await saveDocSession(b.session, withoutImage(), b.api);
    expect(b.log.deleted).toEqual([]);
  });

  it('写盘失败，起点不变，下次还能存', async () => {
    const { log, api, session } = setup();
    const saveMd = api.saveMd;
    api.saveMd = async () => { throw new Error('x'); };
    await expect(saveDocSession(session, changed('第一段', '我'), api)).rejects.toThrow();
    expect(session.baseMd).toBe(MD);
    api.saveMd = saveMd;
    await saveDocSession(session, changed('第一段', '我'), api);
    expect(log.disk).toContain('我');
  });
});
