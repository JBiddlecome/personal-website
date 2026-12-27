"""
Build the 3D surroundings for the /sun page: houses, trees and ground near one spot, and the mountains around it.

The result shows exactly where the spot is, so it goes to the private dossier folder and never into this public
repository. The coordinates are read from the environment; do not commit them.

    HOME_LAT=.. HOME_LON=.. python scripts/build-sun-scene.py    (needs: pip install numpy rasterio pyproj pillow "laspy[lazrs]")
    node dossier/publish.js --sun                                (uploads it to the live site)

Writes sun-scene.json, sun-near.jpg and sun-far.jpg to ~/Dossier/data (override the base folder with DOSSIER_DIR).

Sources (U.S. Geological Survey, public domain, cached in scripts/.moon-cache):
  - 3DEP lidar point cloud, CA_LosAngeles_B23: every roof, tree and fence within 512 m
  - 3DEP 1 arc-second (30 m) terrain, out to 35 km: the same tiles build-moon-skyline.py uses
  - NAIP aerial photos close by and the National Map's imagery farther out, laid over both

Grids are local meters, x east and y north of the spot (web mercator scaled by cos(latitude), good to 0.4%), with
heights relative to the ground at the spot. Rows run north to south.
"""
import base64, importlib, io, json, math, os, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor
import laspy
import numpy as np
from PIL import Image

moon = importlib.import_module('build-moon-skyline')
EPT = 'https://usgs-lidar-public.s3.us-west-2.amazonaws.com/CA_LosAngeles_1_B23/'
NAIP = 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPPlus/ImageServer/exportImage'
WIDE = 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export'   # NAIP times out on big areas
OUT = os.path.join(os.environ.get('DOSSIER_DIR', os.path.join(os.path.expanduser('~'), 'Dossier')), 'data')
R = 6378137.0                    # web mercator's sphere

NEAR, NEAR_CELL = 100, 0.5       # half-width and cell, meters: single roofs and trees
MID, MID_CELL = 512, 1.0         # the neighborhood; stored at every other cell
FAR, FAR_HALF = 35000, 400       # the mountains; cells grow with distance, FAR_HALF of them each way
FAR_BEND = 200.0                 # how soon the far cells start to grow, meters
MID_DEPTH = 11                   # lidar octree level that is dense enough for MID_CELL


class Lidar:
    def __init__(self, x0, y0, k):
        self.x0, self.y0, self.k = x0, y0, k
        self.bounds = json.loads(self.get('ept.json'))['bounds']

    @staticmethod
    def get(name):
        with open(moon.fetch(EPT + name, 'ept_' + name.replace('/', '_')), 'rb') as f:
            return f.read()

    def touches(self, d, x, y, half):
        size = (self.bounds[3] - self.bounds[0]) / 2 ** d
        west, south = self.bounds[0] + x * size, self.bounds[1] + y * size
        h = half / self.k
        return west < self.x0 + h and west + size > self.x0 - h and south < self.y0 + h and south + size > self.y0 - h

    def nodes(self, half, depth, root='0-0-0-0'):
        out = []
        for name, count in json.loads(self.get(f'ept-hierarchy/{root}.json')).items():
            d, x, y, _ = map(int, name.split('-'))
            if d > depth or not self.touches(d, x, y, half):
                continue
            if count == -1 and name != root:
                out += self.nodes(half, depth, name)
            elif count > 0:
                out.append(name)
        return out

    def points(self, half, depth=99):
        """x, y, z, is ground, is one of several returns (light passed through it: leaves, or an edge)."""
        def read(name):
            p = laspy.read(io.BytesIO(self.get(f'ept-data/{name}.laz')))
            x, y = (np.array(p.x) - self.x0) * self.k, (np.array(p.y) - self.y0) * self.k
            c = np.array(p.classification)
            ok = (abs(x) < half) & (abs(y) < half) & ((c == 1) | (c == 2))   # the rest is noise
            return np.c_[x, y, np.array(p.z), c == 2, np.array(p.number_of_returns) > 1][ok]
        with ThreadPoolExecutor(16) as pool:
            return np.concatenate(list(pool.map(read, self.nodes(half, depth))))


def cells(p, half, cell):
    n = int(2 * half / cell) + 1
    return n, np.rint((half - p[:, 1]) / cell).astype(int), np.rint((p[:, 0] + half) / cell).astype(int)


def raster(p, half, cell, how):
    n, i, j = cells(p, half, cell)
    g = np.full((n, n), np.nan)
    how.at(g, (i, j), p[:, 2])
    return g


def box(a, r):
    """Mean of the (2r+1)-wide square around each cell, ignoring empty cells."""
    def total(v):
        s = np.pad(np.pad(v, r, mode='edge').cumsum(0).cumsum(1), ((1, 0), (1, 0)))
        w = 2 * r + 1
        return s[w:, w:] - s[:-w, w:] - s[w:, :-w] + s[:-w, :-w]
    full = ~np.isnan(a)
    count = np.rint(total(full.astype(float)))
    return np.where(count > 0, total(np.where(full, a, 0)) / np.maximum(count, 1), np.nan)


def fill(a):
    while np.isnan(a).any():
        a = np.where(np.isnan(a), box(a, 1), a)
    return a


def split(p, half, cell, cube, bumpy):
    """The solid surface (bare ground plus roofs), and the points above it: trees, cars, fences. One point per `cube`."""
    ground = fill(raster(p[p[:, 3] == 1], half, cell, np.fmin))
    top = fill(raster(p, half, cell, np.fmax))
    n, i, j = cells(p, half, cell)
    several, count = np.zeros((n, n)), np.zeros((n, n))
    np.add.at(several, (i, j), p[:, 4])
    np.add.at(count, (i, j), 1)
    leafy = box(fill(np.where(count > 0, several / np.maximum(count, 1), np.nan)), 2)
    rough = box(abs(top - box(top, 1)), 2)
    # shortcut: this survey doesn't label buildings, so a roof is anything high, smooth and solid. A dense flat-topped
    # hedge can pass as one; switch to labels if a later survey has them.
    roof = (top - ground > 2.2) & (rough < bumpy) & (leafy < 0.4)
    roof = (box(roof.astype(float), 2) > 0.4) & (top - ground > 1.8)
    surface = np.where(roof, top, ground)

    # Points beside or under a roof are its walls and eaves, which the surface already shows.
    eaves = np.where(roof, top, -np.inf)
    for axis in (0, 1):
        eaves = np.max([np.roll(eaves, k, axis) for k in (-2, -1, 0, 1, 2)], axis=0)
    loose = p[(p[:, 2] > surface[i, j] + 0.35) & (p[:, 2] > eaves[i, j] + 0.35)]
    _, first = np.unique(np.floor(loose[:, :3] / cube).astype(int), axis=0, return_index=True)
    return surface, loose[first]


def aerial(service, x0, y0, k, half, name):
    h = half / k
    url = f'{service}?bbox={x0 - h},{y0 - h},{x0 + h},{y0 + h}&bboxSR=3857&imageSR=3857&size=2048,2048&format=jpg&f=image'
    with urllib.request.urlopen(url, timeout=120) as r:
        img = Image.open(io.BytesIO(r.read())).convert('RGB')
    img.save(os.path.join(OUT, name), quality=85)
    return np.asarray(img)


def pack(a, dtype):
    lim = np.iinfo(dtype)
    a = np.rint(a)
    assert np.isfinite(a).all() and a.min() >= lim.min and a.max() <= lim.max, 'value does not fit'
    return base64.b64encode(a.astype(dtype).tobytes()).decode()


def main():
    try:
        lat, lon = float(os.environ['HOME_LAT']), float(os.environ['HOME_LON'])
    except KeyError:
        sys.exit('Set HOME_LAT and HOME_LON (decimal degrees) in the environment.')
    os.makedirs(OUT, exist_ok=True)
    k = math.cos(math.radians(lat))
    x0, y0 = math.radians(lon) * R, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * R
    lidar = Lidar(x0, y0, k)
    photo = aerial(NAIP, x0, y0, k, MID, 'sun-near.jpg')
    aerial(WIDE, x0, y0, k, FAR, 'sun-far.jpg')

    surface, trees = split(lidar.points(NEAR), NEAR, NEAR_CELL, 0.2, 0.22)
    home = surface[surface.shape[0] // 2, surface.shape[0] // 2]
    mid, mid_trees = split(lidar.points(MID, MID_DEPTH), MID, MID_CELL, 1.5, 0.4)
    mid_trees = mid_trees[np.maximum(abs(mid_trees[:, 0]), abs(mid_trees[:, 1])) > NEAR]

    def points(t, size):
        px = np.clip(((t[:, 0] + MID) / (2 * MID) * 2048).astype(int), 0, 2047)
        py = np.clip(((MID - t[:, 1]) / (2 * MID) * 2048).astype(int), 0, 2047)
        height = t[:, 2] - home
        # 2 cm steps reach 655 m, just past the edge of the neighborhood
        return {'size': size, 'twoCm': pack(np.c_[t[:, :2], height] * 50, '<i2'), 'rgb': pack(photo[py, px], 'u1')}

    # The mountains, lowered for the earth's curve less refraction as in build-moon-skyline.py.
    t = np.arange(-FAR_HALF, FAR_HALF + 1) / FAR_HALF
    axis = FAR_BEND * np.sinh(t * math.asinh(FAR / FAR_BEND))
    e, s = np.meshgrid(axis, axis)                     # s runs south
    lons = np.degrees((x0 + e / k) / R)
    lats = np.degrees(2 * np.arctan(np.exp((y0 - s / k) / R)) - math.pi / 2)
    far = moon.Far().height(lons, lats) - (e * e + s * s) * (1 - moon.K) / (2 * moon.R_EARTH)

    scene = {
        'source': 'USGS 3DEP lidar (CA_LosAngeles_B23), 1 arc-second terrain and NAIP photos',
        'lat': lat, 'lon': lon, 'meters': round(float(home), 1),
        'near': {'half': NEAR, 'cell': NEAR_CELL, 'cm': pack((surface - home) * 100, '<i2')},
        'mid': {'half': MID, 'cell': MID_CELL * 2, 'cm': pack((mid[::2, ::2] - home) * 100, '<i2')},
        'far': {'half': FAR, 'axis': [round(float(v), 1) for v in axis], 'dm': pack((far - home) * 10, '<i2')},
        'points': [points(trees, 0.3), points(mid_trees, 1.6)],
    }
    path = os.path.join(OUT, 'sun-scene.json')
    with open(path, 'w') as f:
        json.dump(scene, f, separators=(',', ':'))
    print(f'{len(trees)} + {len(mid_trees)} points, {os.path.getsize(path) / 1e6:.1f} MB')


if __name__ == '__main__':
    main()
