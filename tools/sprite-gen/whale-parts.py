#!/usr/bin/env python3
"""
把藍鯨男孩的尾巴與噴水從 directions 圖的中性格切成獨立部位（規格 §11）。

`python3 tools/sprite-gen/whale-parts.py` → 寫出 `src/img/sprite/parts.png`（3×3、每格 512）：

    0 身體描邊｜1 尾巴描邊｜2 噴水描邊｜3 尾巴｜4 噴水｜5 挖掉尾巴與噴水的身體｜6–8 空

格號就是由下而上的疊放順序。輸入只有版控內的 `src/img/sprite/directions.png`，不經生成模型，
除了接縫後方看不見的重疊區以外不補畫。依賴：numpy、opencv-python-headless、Pillow。

座標是這張圖的實量值，換圖要重量。跑完要把 sha256 寫進 `sprite-manifest.json` 並跑
`node tools/check-sprite-sheets.mjs`。

原圖本身的瑕疵照原樣保留（噴水左瓣平切、腳部淡出）；噴水旁的米色紙底殘留從噴水部位去掉。
"""
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

N = 512
SPRITE_DIR = Path(__file__).resolve().parents[2] / 'src' / 'img' / 'sprite'
STROKE = np.array([130, 124, 118.0])


def disk(r):
    y, x = np.mgrid[-r : r + 1, -r : r + 1]
    return (x * x + y * y <= r * r + r).astype(np.uint8)


def dilate(mask, r):
    return cv2.dilate(mask.astype(np.uint8), disk(r)) > 0


def despeckle(alpha, min_px=12):
    n, labels, stats, _ = cv2.connectedComponentsWithStats((alpha > 0.1).astype(np.uint8), connectivity=4)
    keep = stats[:, cv2.CC_STAT_AREA] >= min_px
    keep[0] = False
    return np.where(keep[labels], alpha, 0)


def stroke_alpha(alpha, r=8.2):
    """部位外緣往外擴 r 像素的描邊 alpha（4 倍超取樣）。"""
    s = 4
    big = Image.fromarray((alpha * 255).astype(np.uint8)).resize((N * s, N * s), Image.BICUBIC)
    big = np.array(big) > 127
    if not big.any():
        return np.zeros((N, N))
    dist = cv2.distanceTransform((~big).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    out = Image.fromarray(((dist <= r * s) * 255).astype(np.uint8)).resize((N, N), Image.BOX)
    return cv2.GaussianBlur(np.array(out) / 255, (7, 7), 0.8, borderType=cv2.BORDER_REFLECT)


def rgba(colour, alpha):
    out = np.zeros((N, N, 4), np.uint8)
    out[..., :3] = np.clip(colour, 0, 255).round()
    out[..., 3] = (np.clip(alpha, 0, 1) * 255).round()
    out[out[..., 3] == 0] = 0
    return out


def layers():
    sheet = Image.open(SPRITE_DIR / 'directions.png').convert('RGBA')
    cell = np.array(sheet.crop((N, N, 2 * N, 2 * N))).astype(float)
    rgb, a = cell[..., :3], cell[..., 3] / 255
    yy, xx = np.mgrid[0:N, 0:N]

    # 把灰色外框環與畫本身分開
    near_out = dilate(a < 0.5, 11)
    is_stroke = (a > 0) & (np.sqrt(((rgb - STROKE) ** 2).sum(-1)) < 30) & near_out
    is_stroke |= (a > 0) & (a < 0.5) & near_out
    art_a = np.where(is_stroke, 0, a)

    # 尾巴：身體輪廓線右側；疊在身體後面
    edge = np.interp(
        yy,
        [355, 390, 400, 410, 420, 430, 440, 450, 460, 470, 490],
        [333, 338, 340, 340.5, 340, 338.5, 337, 336, 334, 330, 324],
    )
    tail_m = (xx > edge) & (yy >= 355) & (yy <= 490)
    tail_a = despeckle(np.where(tail_m, art_a, 0))

    # 噴水：帽兜頂線以上；疊在帽兜後面
    top = np.interp(
        xx, [180, 195, 205, 215, 228, 238, 250, 262, 280, 300], [84, 84, 85, 87, 90, 94, 101, 108, 122, 140]
    )
    spout_m = (yy < top) & (xx >= 190) & (xx <= 300)
    spout_a = despeckle(np.where(spout_m, art_a, 0))
    # 噴水兩瓣之間的米色紙底（原圖瑕疵）：從部位裡去掉
    cream = spout_m & (rgb[..., 0] > 205) & (rgb[..., 0] - rgb[..., 2] > 8) & (rgb[..., 1] > 190)
    cream = dilate(cream, 1) & spout_m & (rgb.sum(-1) > 330) & (rgb[..., 0] >= rgb[..., 2])
    spout_a = despeckle(np.where(cream, 0, spout_a))

    # 身體：挖掉兩個部位
    body_a = art_a.copy()
    body_a[tail_m | spout_m] = 0
    body_a[(yy >= 393) & (yy <= 403) & (xx > 341)] = 0  # 尾巴自己上緣線的殘段

    # 外框環：沿用原像素，只在部位附近依新輪廓重畫
    zone = dilate((tail_a > 0.1) | (spout_m & (a > 0.1)), 11)
    body_stroke = rgba(
        np.where(zone[..., None], STROKE, rgb),
        np.where(zone, stroke_alpha(body_a), np.where(is_stroke, a, 0)),
    )

    # 接縫後方看不見的重疊，轉動時才不會露縫
    tail_art_a, tail_rgb = tail_a.copy(), rgb.copy()
    for y in range(404, 457):
        xs = np.nonzero(tail_a[y] > 0.9)[0]
        if len(xs) < 6 or xs[0] > 350:
            continue
        x0 = xs[0]
        tail_rgb[y, x0 - 22 : x0] = np.median(tail_rgb[y, x0 + 1 : x0 + 12], axis=0)
        tail_art_a[y, x0 - 22 : x0] = 1
    spout_art_a, spout_rgb = spout_a.copy(), rgb.copy()
    for x in range(208, 241):
        ys = np.nonzero(spout_a[:, x] > 0.9)[0]
        if len(ys) == 0 or ys[-1] < top[0, x] - 3:  # 水滴，不是噴水根部
            continue
        y1 = ys[-1]
        spout_rgb[y1 - 1 : y1 + 9, x] = spout_rgb[y1 - 3, x]
        spout_art_a[y1 - 1 : y1 + 9, x] = 1

    flat = np.broadcast_to(STROKE, rgb.shape)
    return [
        body_stroke,
        rgba(flat, stroke_alpha(tail_a)),
        rgba(flat, stroke_alpha(spout_a)),
        rgba(tail_rgb, tail_art_a),
        rgba(spout_rgb, spout_art_a),
        rgba(rgb, body_a),
    ]


def main():
    out = Image.new('RGBA', (3 * N, 3 * N))
    for i, layer in enumerate(layers()):
        out.paste(Image.fromarray(layer), ((i % 3) * N, (i // 3) * N))
    out.save(SPRITE_DIR / 'parts.png', optimize=True)
    print(f'parts.png: {(SPRITE_DIR / "parts.png").stat().st_size} bytes')


if __name__ == '__main__':
    main()
