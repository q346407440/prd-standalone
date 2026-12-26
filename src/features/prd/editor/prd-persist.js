/**
 * 保存一篇文档：只换改过的块，和磁盘上别人的改动合在一起再写。
 *
 * session 是「现在打开的这篇」：
 *   slug、mdPath —— 写到哪
 *   baseMd —— 页面上的块是从哪份原文来的（合并的共同起点）
 *   diskMd —— 上次看到的磁盘内容
 * 保存全程只认传进来的 session，中途切了文档也不会写到别的文档里。
 */

import { serializePrdPreserving } from './prd-preserve.js';
import { mergeThreeWay } from './prd-merge.js';
import { diffRemovedPrdPaths } from './prd-utils.js';

export function createDocSession({ slug, mdPath, md }) {
  return { slug, mdPath, baseMd: md, diskMd: md };
}

/**
 * @param {object} session 保存后会更新 baseMd、diskMd
 * @param {object[]} blocks
 * @param {{ fetchMd, saveMd, deleteImage, keepConflictCopy }} api
 * @returns {Promise<{ written: boolean, external: boolean, conflicts: number }>}
 *   external：磁盘上有页面还没显示的内容，要重新载入
 */
export async function saveDocSession(session, blocks, api) {
  const ours = serializePrdPreserving(session.baseMd, blocks);
  if (ours === session.diskMd) return { written: false, external: false, conflicts: 0 };

  const theirs = await api.fetchMd(session.mdPath);
  const { text, conflicts } = mergeThreeWay(session.baseMd, ours, theirs);
  if (conflicts) await api.keepConflictCopy(session.slug, theirs);

  const written = text !== theirs;
  if (written) await api.saveMd(text, session.slug);

  const stillGone = new Set(diffRemovedPrdPaths(session.baseMd, text));
  const removed = diffRemovedPrdPaths(session.baseMd, ours).filter((p) => stillGone.has(p));
  for (const p of removed) await api.deleteImage(p, session.slug).catch(() => {});

  session.baseMd = ours;
  session.diskMd = text;
  return { written, external: text !== ours, conflicts };
}
