#!/usr/bin/env python3
"""Trim near-white empty margins from PNGs (in-place)."""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image


def content_bbox(im: Image.Image, white_thresh: int = 250, min_ratio: float = 0.002):
    arr = np.asarray(im.convert("RGB"))
    white = (
        (arr[:, :, 0] >= white_thresh)
        & (arr[:, :, 1] >= white_thresh)
        & (arr[:, :, 2] >= white_thresh)
    )
    content = ~white
    h, w = content.shape
    left = top = 0
    right, bottom = w, h
    for x in range(w):
        if content[:, x].mean() >= min_ratio:
            left = x
            break
    for x in range(w - 1, -1, -1):
        if content[:, x].mean() >= min_ratio:
            right = x + 1
            break
    for y in range(h):
        if content[y, :].mean() >= min_ratio:
            top = y
            break
    for y in range(h - 1, -1, -1):
        if content[y, :].mean() >= min_ratio:
            bottom = y + 1
            break
    if right <= left or bottom <= top:
        return None
    pad = 2
    return (
        max(0, left - pad),
        max(0, top - pad),
        min(w, right + pad),
        min(h, bottom + pad),
    )


def main() -> None:
    paths = [Path(p) for p in sys.argv[1:]]
    if not paths:
        print("Usage: trim-white-borders.py <png>...", file=sys.stderr)
        sys.exit(2)
    for path in paths:
        im = Image.open(path)
        before = im.size
        box = content_bbox(im)
        if not box:
            print(f"{path.name}: {before} -> skip(no-content)")
            continue
        cropped = im.crop(box)
        if cropped.size[0] < before[0] - 8 or cropped.size[1] < before[1] - 8:
            cropped.save(path)
            print(f"{path.name}: {before} -> {cropped.size} cropped")
        else:
            print(f"{path.name}: {before} -> kept")


if __name__ == "__main__":
    main()
