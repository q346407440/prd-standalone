/**
 * 两个字符串数组的最长公共子序列，返回配对下标 [[i, j], …]（按先后）。
 * 先掐头去尾；中间小就用动态规划，大就拿两边都只出现一次的项当锚点，分段再算。
 */

const DP_CELL_LIMIT = 4_000_000;

function dpPairs(a, b, a0, a1, b0, b1, out) {
  const n = a1 - a0;
  const m = b1 - b0;
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[a0 + i] === b[b0 + j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[a0 + i] === b[b0 + j]) {
      out.push([a0 + i, b0 + j]);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1;
    else j += 1;
  }
}

/** 两边都只出现一次的项，按 b 的位置取最长递增子序列 */
function uniqueAnchors(a, b, a0, a1, b0, b1) {
  const count = new Map();
  const note = (list, from, to, key) => {
    for (let k = from; k < to; k += 1) {
      const rec = count.get(list[k]) || { a: 0, b: 0, ai: -1, bi: -1 };
      rec[key] += 1;
      rec[`${key}i`] = k;
      count.set(list[k], rec);
    }
  };
  note(a, a0, a1, 'a');
  note(b, b0, b1, 'b');
  const pairs = [...count.values()]
    .filter((r) => r.a === 1 && r.b === 1)
    .map((r) => [r.ai, r.bi])
    .sort((x, y) => x[0] - y[0]);
  const tails = [];
  const prev = new Array(pairs.length).fill(-1);
  pairs.forEach(([, bi], k) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < bi) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[k] = tails[lo - 1];
    tails[lo] = k;
  });
  const chain = [];
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) chain.push(pairs[k]);
  return chain.reverse();
}

function collect(a, b, a0, a1, b0, b1, out) {
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
    out.push([a0, b0]);
    a0 += 1;
    b0 += 1;
  }
  const tail = [];
  while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
    a1 -= 1;
    b1 -= 1;
    tail.push([a1, b1]);
  }
  if (a0 < a1 && b0 < b1) {
    if ((a1 - a0) * (b1 - b0) <= DP_CELL_LIMIT) {
      dpPairs(a, b, a0, a1, b0, b1, out);
    } else {
      let pa = a0;
      let pb = b0;
      for (const [ai, bi] of uniqueAnchors(a, b, a0, a1, b0, b1)) {
        collect(a, b, pa, ai, pb, bi, out);
        out.push([ai, bi]);
        pa = ai + 1;
        pb = bi + 1;
      }
      if (pa > a0 || pb > b0) collect(a, b, pa, a1, pb, b1, out);
    }
  }
  for (let k = tail.length - 1; k >= 0; k -= 1) out.push(tail[k]);
}

export function lcsPairs(a, b) {
  const out = [];
  collect(a, b, 0, a.length, 0, b.length, out);
  return out;
}

/**
 * 把新旧两列对上：内容一样的直接配对；夹在中间、两边剩的个数相同的，按先后配成「改过的那一项」。
 * @returns {{ baseIndex: number, same: boolean }[]} 新列每一项对应旧列的下标，没有就是 -1
 */
export function alignToBase(base, next) {
  const result = next.map(() => ({ baseIndex: -1, same: false }));
  let pb = 0;
  let pn = 0;
  const fillGap = (b, n) => {
    if (b - pb === n - pn) {
      for (let k = 0; k < n - pn; k += 1) result[pn + k] = { baseIndex: pb + k, same: false };
    }
  };
  for (const [b, n] of lcsPairs(base, next)) {
    fillGap(b, n);
    result[n] = { baseIndex: b, same: true };
    pb = b + 1;
    pn = n + 1;
  }
  fillGap(base.length, next.length);
  return result;
}
