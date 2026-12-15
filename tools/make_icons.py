"""Génère les icônes PNG (même dessin que public/icons/icon.svg). Usage : python3 tools/make_icons.py"""
import zlib, struct, os
import numpy as np

OUT = os.path.join(os.path.dirname(__file__), '..', 'public', 'icons')

def bez(p0, p1, p2, p3, n=60):
    t = np.linspace(0, 1, n)[:, None]
    return (1-t)**3*p0 + 3*(1-t)**2*t*p1 + 3*(1-t)*t**2*p2 + t**3*p3

def path_points():
    # M70 290 c40 0 40-110 80-110 s40 190 80 190 40-250 80-250 40 170 80 170 30-60 52-60
    pts = []
    cur = np.array([70., 290.])
    segs = [((40, 0), (40, -110), (80, -110))]
    rel_s = [((40, 190), (80, 190)), ((40, -250), (80, -250)), ((40, 170), (80, 170)), ((30, -60), (52, -60))]
    c1, c2, e = [np.array(v, float) for v in segs[0]]
    p1, p2, p3 = cur + c1, cur + c2, cur + e
    pts.append(bez(cur, p1, p2, p3)); prev_c2 = p2; cur = p3
    for c2r, er in rel_s:
        p1 = 2*cur - prev_c2
        p2 = cur + np.array(c2r, float); p3 = cur + np.array(er, float)
        pts.append(bez(cur, p1, p2, p3)); prev_c2 = p2; cur = p3
    return np.vstack(pts)

def render(size, maskable=False):
    ss = 3
    N = size * ss
    scale = N / 512.0
    yy, xx = np.mgrid[0:N, 0:N].astype(np.float32) + 0.5
    X, Y = xx / scale, yy / scale  # coordonnées SVG
    # fond dégradé diagonal
    t = np.clip((X + Y) / 1024.0, 0, 1)[..., None]
    c0 = np.array([0x2a, 0x1d, 0x6b], np.float32); c1 = np.array([0x0b, 0x0a, 0x1a], np.float32)
    img = c0 * (1 - t) + c1 * t
    alpha = np.ones((N, N), np.float32)
    if not maskable:
        r = 112.0
        dx = np.maximum(np.maximum(r - X, X - (512 - r)), 0)
        dy = np.maximum(np.maximum(r - Y, Y - (512 - r)), 0)
        alpha = (np.hypot(dx, dy) <= r).astype(np.float32)
    # trait
    pts = path_points()
    if maskable:  # zone sûre : réduire le dessin à 76 % autour du centre
        pts = (pts - 256) * 0.76 + 256
    w = 34 * (0.76 if maskable else 1)
    d = np.full((N, N), 1e9, np.float32)
    a, b = pts[:-1], pts[1:]
    for (ax, ay), (bx, by) in zip(a, b):
        x0, x1 = min(ax, bx) - w - 90, max(ax, bx) + w + 90
        y0, y1 = min(ay, by) - w - 90, max(ay, by) + w + 90
        i0, i1 = max(0, int(y0 * scale)), min(N, int(y1 * scale) + 1)
        j0, j1 = max(0, int(x0 * scale)), min(N, int(x1 * scale) + 1)
        if i0 >= i1 or j0 >= j1: continue
        px, py = X[i0:i1, j0:j1], Y[i0:i1, j0:j1]
        vx, vy = bx - ax, by - ay
        L = vx*vx + vy*vy or 1e-9
        u = np.clip(((px - ax)*vx + (py - ay)*vy) / L, 0, 1)
        dist = np.hypot(px - (ax + u*vx), py - (ay + u*vy))
        d[i0:i1, j0:j1] = np.minimum(d[i0:i1, j0:j1], dist)
    stroke = (d <= w / 2).astype(np.float32)[..., None]
    gx = np.clip((X - 70) / (474 - 70), 0, 1)
    stops = [(0, (0x7c, 0xf7, 0xff)), (0.55, (0x8b, 0x6b, 0xff)), (1, (0xff, 0x5e, 0xcb))]
    sc = np.zeros((N, N, 3), np.float32)
    for (s0, k0), (s1, k1) in zip(stops[:-1], stops[1:]):
        m = (gx >= s0) & (gx <= s1)
        f = ((gx - s0) / (s1 - s0))[..., None]
        col = np.array(k0, np.float32) * (1 - f) + np.array(k1, np.float32) * f
        sc[m] = col[m]
    # halo
    glow = np.exp(-np.maximum(d - w/2, 0) / 18.0)[..., None] * 0.35
    img = img * (1 - stroke) + sc * stroke
    img = img + (sc * glow) * (1 - stroke)
    img = np.clip(img, 0, 255)
    rgba = np.concatenate([img, alpha[..., None] * 255], axis=2)
    rgba = rgba.reshape(size, ss, size, ss, 4).mean(axis=(1, 3))
    return rgba.astype(np.uint8)

def write_png(path, rgba):
    h, w, _ = rgba.shape
    raw = b''.join(b'\x00' + rgba[y].tobytes() for y in range(h))
    def chunk(t, data):
        c = struct.pack('>I', len(data)) + t + data
        return c + struct.pack('>I', zlib.crc32(t + data) & 0xffffffff)
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    open(path, 'wb').write(png)

if __name__ == '__main__':
    write_png(os.path.join(OUT, 'icon-512.png'), render(512))
    write_png(os.path.join(OUT, 'icon-192.png'), render(192))
    write_png(os.path.join(OUT, 'icon-maskable-512.png'), render(512, maskable=True))
    write_png(os.path.join(OUT, 'apple-touch-icon.png'), render(180, maskable=True))
    print('ok')
