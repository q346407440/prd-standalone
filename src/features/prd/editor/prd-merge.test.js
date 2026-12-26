import { describe, expect, it } from 'vitest';
import { mergeThreeWay } from './prd-merge.js';
import { lcsPairs } from './prd-lcs.js';

const BASE = 'a\nb\nc\nd\ne\n';

describe('mergeThreeWay', () => {
  it('两边改了不同的行，都留下', () => {
    expect(mergeThreeWay(BASE, 'a\nB\nc\nd\ne\n', 'a\nb\nc\nd\nE\n新\n')).toEqual({ text: 'a\nB\nc\nd\nE\n新\n', conflicts: 0 });
  });

  it('只有一边改，用改过的', () => {
    expect(mergeThreeWay(BASE, BASE, 'x\n')).toEqual({ text: 'x\n', conflicts: 0 });
    expect(mergeThreeWay(BASE, 'x\n', BASE)).toEqual({ text: 'x\n', conflicts: 0 });
  });

  it('改了同一行，留页面上的，记一处冲突', () => {
    expect(mergeThreeWay(BASE, 'a\n我\nc\nd\ne\n', 'a\n他\nc\nd\ne\n')).toEqual({ text: 'a\n我\nc\nd\ne\n', conflicts: 1 });
  });

  it('两边改得一样，不算冲突', () => {
    expect(mergeThreeWay(BASE, 'a\nX\nc\nd\ne\n', 'a\nX\nc\nD\ne\n')).toEqual({ text: 'a\nX\nc\nD\ne\n', conflicts: 0 });
  });
});

describe('lcsPairs', () => {
  it('很长的两份也能对上', () => {
    const a = Array.from({ length: 5000 }, (_, i) => `行${i}`);
    const b = a.filter((_, i) => i !== 10 && i !== 4000).map((x, i) => (i === 2500 ? '改' : x));
    expect(lcsPairs(['头', ...a, '尾'], ['顶', ...b, '底'])).toHaveLength(4997);
  });
});
