"""
Build assets/moon/skyline.json for the /moon page: the height of the terrain skyline, in degrees above
level, for every direction the moon can rise in, as seen from one spot.

The viewing spot is private. This repository is public, so the coordinates are read from the environment
and are never written to the output or the log. Do not commit them. For the same reason, do not add crest distances
or peak bearings to the output: together they pin down the spot.

    HOME_LAT=.. HOME_LON=.. python scripts/build-moon-skyline.py      (needs: pip install numpy rasterio pyproj)

Sources (USGS 3D Elevation Program, public domain, downloaded on first run, about 5 GB):
  - 1 m lidar bare-earth terrain, project CA_LosAngeles_B23 (out to 11 km: the Verdugo Mountains)
  - 1 m lidar, project CA_LosAngeles_2016: an older, separate survey, used only to cross-check the first
  - 1 arc-second (30 m) terrain, 11 km to 170 km: what shows past the south end of the Verdugos

Method: from eye height, walk outward along each azimuth on the GRS80 ellipsoid, read the terrain height,
lower it for the earth's curvature less terrestrial refraction (k = 0.13), and keep the steepest angle.
Trees, buildings and towers are not in bare-earth terrain.
"""
import json, os, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import rasterio
from pyproj import Geod, Transformer

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.environ.get('MOON_CACHE', os.path.join(HERE, '.moon-cache'))
OUT = os.path.join(HERE, '..', 'assets', 'moon', 'skyline.json')
S3 = 'https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/'
LIDAR = {
    '2023': 'USGS_1M_11_{}_CA_LosAngeles_B23.tif',
    '2016': 'USGS_one_meter_{}_CA_LosAngeles_2016.tif',
}
PROJECT = {'2023': 'CA_LosAngeles_B23', '2016': 'CA_LosAngeles_2016'}
TILES = ['x37y378', 'x37y379', 'x38y378', 'x38y379', 'x39y378', 'x39y379']
FAR_TILES = ['n35w119', 'n35w118', 'n35w117', 'n34w119', 'n34w118', 'n34w117']

EYE_M = 1.7                    # eye height above the ground
AZ0, AZ1, STEP = 40.0, 140.0, 0.02
SPLIT_M = 11000                # lidar inside this distance, 30 m terrain beyond it
R_EARTH, K = 6371000.0, 0.13
BANDS_M = [150, 3300, 4300, 5600, 11000, 170000]   # depth layers, only used to draw the hills
VERDUGO_EAST_LON = -118.235    # skyline points west of this and nearer than SPLIT_M belong to the Verdugos
VERDUGO_SOUTH_LAT = 34.165

geod = Geod(ellps='GRS80')
utm = Transformer.from_crs(4269, 26911, always_xy=True)


def fetch(url, name):
    path = os.path.join(CACHE, name)
    if not os.path.exists(path):
        os.makedirs(CACHE, exist_ok=True)
        urllib.request.urlretrieve(url, path + '.part')
        os.replace(path + '.part', path)
    return path


def bilinear(grid, row, col):
    r0, c0 = np.floor(row).astype(int), np.floor(col).astype(int)
    ok = (r0 >= 0) & (c0 >= 0) & (r0 < grid.shape[0] - 1) & (c0 < grid.shape[1] - 1)
    r0, c0 = np.where(ok, r0, 0), np.where(ok, c0, 0)
    fr, fc = row - r0, col - c0
    v = ((grid[r0, c0] * (1 - fr) + grid[r0 + 1, c0] * fr) * (1 - fc)
         + (grid[r0, c0 + 1] * (1 - fr) + grid[r0 + 1, c0 + 1] * fr) * fc)
    return np.where(ok, v, np.nan)


class Lidar:
    """1 m tiles merged into one UTM 11N grid (tiles are 10 km plus a 6 m overlap on each side)."""
    E0, N1, W, H = 375000, 3790000, 18000, 18000

    def __init__(self, year):
        self.z = np.full((self.H, self.W), np.nan, 'f4')
        base = f'{S3}1m/Projects/{PROJECT[year]}/TIFF/'
        names = [LIDAR[year].format(t) for t in TILES]
        with ThreadPoolExecutor(6) as pool:
            list(pool.map(lambda n: self.add(fetch(base + n, n)), names))

    def add(self, path):
        with rasterio.open(path) as d:
            a, t = d.read(1), d.transform
        a = np.where(a < -1000, np.nan, a)[6:-6, 6:-6]
        r0, c0 = round(self.N1 - (t.f - 6)), round(t.c + 6 - self.E0)
        r1, c1 = max(r0, 0), max(c0, 0)
        r2, c2 = min(r0 + a.shape[0], self.H), min(c0 + a.shape[1], self.W)
        if r2 > r1 and c2 > c1:
            self.z[r1:r2, c1:c2] = a[r1 - r0:r2 - r0, c1 - c0:c2 - c0]

    def height(self, lon, lat):
        x, y = utm.transform(lon, lat)
        return bilinear(self.z, self.N1 - np.asarray(y) - .5, np.asarray(x) - self.E0 - .5)


class Far:
    def __init__(self):
        with ThreadPoolExecutor(6) as pool:
            self.tiles = list(pool.map(self.load, FAR_TILES))

    @staticmethod
    def load(t):
        name = f'USGS_1_{t}.tif'
        with rasterio.open(fetch(f'{S3}1/TIFF/current/{t}/{name}', name)) as d:
            a = d.read(1)
            return np.where(a < -1000, 0, a), d.transform

    def height(self, lon, lat):
        out = np.full(np.shape(lon), np.nan)
        for a, t in self.tiles:
            v = bilinear(a, (t.f - lat) / -t.e - .5, (lon - t.c) / t.a - .5)
            out = np.where(np.isnan(out), v, out)
        return out


def cast(az, home, eye, grid, dist):
    lon, lat, _ = geod.fwd(np.full(dist.size, home[0]), np.full(dist.size, home[1]), np.full(dist.size, az), dist)
    z = grid.height(lon, lat)
    drop = dist * dist * (1 - K) / (2 * R_EARTH)
    return np.degrees(np.arctan((z - eye - drop) / dist)), z, lon, lat


def main():
    try:
        home = (float(os.environ['HOME_LON']), float(os.environ['HOME_LAT']))
    except KeyError:
        sys.exit('Set HOME_LAT and HOME_LON (decimal degrees) in the environment.')
    lidar, far = Lidar('2023'), Far()
    eye = float(lidar.height(*home)) + EYE_M
    near_d, far_d = np.arange(BANDS_M[0], SPLIT_M, 1.5), np.arange(SPLIT_M, BANDS_M[-1], 30.0)
    dist = np.concatenate([near_d, far_d])
    azs = np.round(np.arange(AZ0, AZ1 + STEP / 2, STEP), 2)

    def ray(az):
        parts = [cast(az, home, eye, g, d) for g, d in ((lidar, near_d), (far, far_d))]
        ang, z, lon, lat = (np.concatenate(p) for p in zip(*parts))
        i = int(np.nanargmax(ang))
        verdugo = dist[i] < SPLIT_M and lon[i] < VERDUGO_EAST_LON and lat[i] > VERDUGO_SOUTH_LAT
        bands = [float(np.nanmax(ang[(dist >= a) & (dist < b)])) for a, b in zip(BANDS_M, BANDS_M[1:])]
        return float(ang[i]), verdugo, bands

    with ThreadPoolExecutor(os.cpu_count()) as pool:
        rows = list(pool.map(ray, azs))
    alt = np.array([r[0] for r in rows])

    # Where the last Verdugo skyline point is; south of this the moon comes up over lower, more distant ground.
    verdugo_end = float(azs[[i for i, r in enumerate(rows) if r[1]][-1]])

    if '--check' in sys.argv:
        old = Lidar('2016')
        eye2 = float(old.height(*home)) + EYE_M
        sel = np.arange(0, azs.size, 10)
        sel = sel[azs[sel] <= verdugo_end]
        with ThreadPoolExecutor(os.cpu_count()) as pool:
            a16 = np.array(list(pool.map(lambda i: np.nanmax(cast(azs[i], home, eye2, old, near_d)[0]), sel)))
        d = alt[sel] - a16
        print(f'2023 minus 2016 survey, Verdugo skyline: mean {d.mean():+.4f} deg, '
              f'95% within {np.percentile(abs(d), 95):.4f}, max {abs(d).max():.4f}')

    every = 5                  # coarser spacing for the values that are only shown or drawn
    data = {
        'source': 'USGS 3DEP 1 m lidar (CA_LosAngeles_B23) and 1 arc-second terrain',
        'az0': AZ0, 'step': STEP,
        'alt': [round(a * 1000) for a in alt],                                  # thousandths of a degree
        'verdugoEnd': round(verdugo_end, 1),
        'coarseStep': round(STEP * every, 2),
        'layers': [[round(r[2][b] * 100) for r in rows[::every]] for b in range(len(BANDS_M) - 1)],  # hundredths
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w') as f:
        json.dump(data, f, separators=(',', ':'))
    print(f'{len(azs)} directions, {alt.min():.2f} to {alt.max():.2f} deg, Verdugos end at {verdugo_end:.1f}, '
          f'{os.path.getsize(OUT) / 1024:.0f} KB')


if __name__ == '__main__':
    main()
