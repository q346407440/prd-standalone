/**
 * 三方合并（按行）：base 是两边共同的起点，ours 是页面上改的，theirs 是磁盘上别人改的。
 * 只有一边改过的，用改过的；两边改了同一处又不一样的，留 ours，并计一处冲突。
 */

import { lcsPairs } from './prd-lcs.js';

function matchMap(base, other) {
  const map = new Array(base.length).fill(-1);
  for (const [i, j] of lcsPairs(base, other)) map[i] = j;
  return map;
}

export function mergeThreeWay(baseText, oursText, theirsText) {
  if (oursText === theirsText || theirsText === baseText) return { text: oursText, conflicts: 0 };
  if (oursText === baseText) return { text: theirsText, conflicts: 0 };

  const base = baseText.split('\n');
  const ours = oursText.split('\n');
  const theirs = theirsText.split('\n');
  const toOurs = matchMap(base, ours);
  const toTheirs = matchMap(base, theirs);

  const out = [];
  let conflicts = 0;
  let b = 0;
  let o = 0;
  let t = 0;
  const flush = (bEnd, oEnd, tEnd) => {
    const bs = base.slice(b, bEnd);
    const os = ours.slice(o, oEnd);
    const ts = theirs.slice(t, tEnd);
    const same = (x, y) => x.length === y.length && x.every((line, k) => line === y[k]);
    if (same(os, bs)) out.push(...ts);
    else {
      if (!same(ts, bs) && !same(ts, os)) conflicts += 1;
      out.push(...os);
    }
  };
  for (let k = 0; k < base.length; k += 1) {
    if (toOurs[k] < 0 || toTheirs[k] < 0) continue;
    flush(k, toOurs[k], toTheirs[k]);
    out.push(base[k]);
    b = k + 1;
    o = toOurs[k] + 1;
    t = toTheirs[k] + 1;
  }
  flush(base.length, ours.length, theirs.length);
  return { text: out.join('\n'), conflicts };
}
