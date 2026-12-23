// Converts the 3-30-300 source data (Lambert 93, QGIS project
// "envoi_ludo_vegestrate") into light files for the web view.
//
// Usage:
//   node --max-old-space-size=6144 scripts/prepare-3-30-300.mjs <Data folder>
//
// <Data folder> must hold:
//   - quartiers_30.geojson                     neighbourhoods with their canopy %  (the "30")
//   - batiments_nb_arbres_visibles_mdl.gpkg    buildings with visible tree counts  (the "3")
//   - arbres_complets_mdl.geojson              every known tree (PCRS, AA, OSM, MODEL)
//   - parcs_300.geojson                        green spaces with their vegetation/canopy (the "300")
//
// Outputs (in public/layers):
//   - GeoJSON/quartiers_30.geojson         WGS84 polygons: nom, commune, pct
//   - GeoJSON/quartiers_30_labels.geojson  one label point per neighbourhood
//   - bin/buildings_3.bin   Float32 triplets [lon, lat, nb_arbres_total], one per
//                           building, at the centre of its bounding box
//   - bin/trees_all.bin     Float32 pairs [lon, lat], every tree except the
//                           alignment trees ("AA", Grand Lyon data judged too
//                           unreliable; drop the filter in prepareTrees() to keep them)
//   - GeoJSON/parcs_300.geojson  WGS84 green spaces: nom, surface, pct_veg,
//                           pct_canopee, and `qualifies` when the park counts for
//                           the 300 rule (same criteria as the QGIS "Parcs" style)

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import proj4 from 'proj4';

const dataDir = process.argv[2];
if (!dataDir) {
    console.error('Usage: node scripts/prepare-3-30-300.mjs <Data folder>');
    process.exit(1);
}
const outDir = path.resolve('public/layers');
fs.mkdirSync(path.join(outDir, 'bin'), { recursive: true });

proj4.defs('EPSG:2154', '+proj=lcc +lat_0=46.5 +lon_0=3 +lat_1=49 +lat_2=44 +x_0=700000 +y_0=6600000 '
    + '+ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs');
const toWgs84 = proj4('EPSG:2154', 'EPSG:4326').forward;
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;

// --- Neighbourhoods (the "30") ------------------------------------------------

function ringArea(ring) {
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        a += (ring[j][0] * ring[i][1]) - (ring[i][0] * ring[j][1]);
    }
    return a / 2;
}

function ringCentroid(ring) {
    let x = 0;
    let y = 0;
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const f = (ring[j][0] * ring[i][1]) - (ring[i][0] * ring[j][1]);
        x += (ring[j][0] + ring[i][0]) * f;
        y += (ring[j][1] + ring[i][1]) * f;
        a += f;
    }
    return [x / (3 * a), y / (3 * a)];
}

function insideRing([x, y], ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

// A point inside the largest polygon: its centroid, or else the middle of the
// widest horizontal chord through the centroid's latitude.
function labelPoint(polygons) {
    const outer = polygons.map(p => p[0]).sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)))[0];
    const c = ringCentroid(outer);
    if (insideRing(c, outer)) {
        return c;
    }
    const xs = [];
    for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
        const [xi, yi] = outer[i];
        const [xj, yj] = outer[j];
        if ((yi > c[1]) !== (yj > c[1])) {
            xs.push(((xj - xi) * (c[1] - yi)) / (yj - yi) + xi);
        }
    }
    xs.sort((a, b) => a - b);
    let best = [outer[0][0], outer[0][1]];
    let width = -1;
    for (let i = 0; i + 1 < xs.length; i += 2) {
        if (xs[i + 1] - xs[i] > width) {
            width = xs[i + 1] - xs[i];
            best = [(xs[i] + xs[i + 1]) / 2, c[1]];
        }
    }
    return best;
}

function prepareNeighbourhoods() {
    const src = JSON.parse(fs.readFileSync(path.join(dataDir, 'quartiers_30.geojson'), 'utf8'));
    const polygons = [];
    const labels = [];
    src.features.forEach((f) => {
        const p = f.properties;
        const parts = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
        const lambert = parts.map(rings => rings.map(ring => ring.map(([x, y]) => [x, y])));
        const wgs = lambert.map(rings => rings.map(ring => ring.map((xy) => {
            const [lon, lat] = toWgs84(xy);
            return [round(lon, 6), round(lat, 6)];
        })));
        const properties = {
            nom: p.NOM,
            commune: p.Commune,
            pct: round(p.pourcentage_arbo ?? 0, 1),
        };
        polygons.push({ type: 'Feature', properties, geometry: { type: 'MultiPolygon', coordinates: wgs } });
        const [lon, lat] = toWgs84(labelPoint(lambert));
        labels.push({
            type: 'Feature',
            properties,
            geometry: { type: 'Point', coordinates: [round(lon, 6), round(lat, 6)] },
        });
    });
    const write = (name, features) => fs.writeFileSync(path.join(outDir, 'GeoJSON', name),
        JSON.stringify({ type: 'FeatureCollection', features }));
    write('quartiers_30.geojson', polygons);
    write('quartiers_30_labels.geojson', labels);
    console.log(`neighbourhoods: ${polygons.length}`);
}

// --- Buildings (the "3") ------------------------------------------------------

// Bounding box of a GeoPackage geometry blob: from its envelope when present,
// otherwise by walking the WKB (Multi)Polygon, Z or not.
function gpkgBounds(blob) {
    const b = Buffer.from(blob);
    const flags = b[3];
    const le = (flags & 1) === 1;
    const envelope = (flags >> 1) & 7;
    const d = o => (le ? b.readDoubleLE(o) : b.readDoubleBE(o));
    if (envelope > 0) {
        return [d(8), d(24), d(16), d(32)]; // minx, miny, maxx, maxy
    }
    const sizes = [0, 32, 48, 48, 64];
    let o = 8 + sizes[envelope];
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    function geometry() {
        const wle = b[o] === 1;
        const u32 = () => { const v = wle ? b.readUInt32LE(o) : b.readUInt32BE(o); o += 4; return v; };
        const f64 = () => { const v = wle ? b.readDoubleLE(o) : b.readDoubleBE(o); o += 8; return v; };
        o += 1;
        let type = u32();
        let dims = 2;
        if (type > 3000) { dims = 4; type -= 3000; } else if (type > 2000) { dims = 3; type -= 2000; } else if (type > 1000) { dims = 3; type -= 1000; }
        if (type & 0x80000000) { dims = 3; type &= 0xffff; }
        if (type === 3) {
            const rings = u32();
            for (let r = 0; r < rings; r++) {
                const n = u32();
                for (let i = 0; i < n; i++) {
                    const x = f64();
                    const y = f64();
                    o += 8 * (dims - 2);
                    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
                    box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
                }
            }
        } else if (type === 6) {
            const n = u32();
            for (let i = 0; i < n; i++) {
                geometry();
            }
        } else {
            throw new Error(`unsupported WKB type ${type}`);
        }
    }
    geometry();
    return box;
}

function prepareBuildings() {
    const db = new DatabaseSync(path.join(dataDir, 'batiments_nb_arbres_visibles_mdl.gpkg'), { readOnly: true });
    const rows = db.prepare('SELECT geom, nb_arbres_total FROM batiments_resultats WHERE geom IS NOT NULL').all();
    const out = new Float32Array(rows.length * 3);
    rows.forEach((row, i) => {
        const [minx, miny, maxx, maxy] = gpkgBounds(row.geom);
        const [lon, lat] = toWgs84([(minx + maxx) / 2, (miny + maxy) / 2]);
        out[i * 3] = lon;
        out[i * 3 + 1] = lat;
        out[i * 3 + 2] = row.nb_arbres_total ?? 0;
    });
    fs.writeFileSync(path.join(outDir, 'bin', 'buildings_3.bin'), Buffer.from(out.buffer));
    console.log(`buildings: ${rows.length}`);
}

// --- Trees ----------------------------------------------------------------------

function prepareTrees() {
    const src = JSON.parse(fs.readFileSync(path.join(dataDir, 'arbres_complets_mdl.geojson'), 'utf8'));
    const kept = src.features.filter(f => f.geometry && f.properties.source !== 'AA'
        && Number.isFinite(f.geometry.coordinates[0]) && Number.isFinite(f.geometry.coordinates[1]));
    const out = new Float32Array(kept.length * 2);
    kept.forEach((f, i) => {
        const [lon, lat] = toWgs84(f.geometry.coordinates.slice(0, 2));
        out[i * 2] = lon;
        out[i * 2 + 1] = lat;
    });
    fs.writeFileSync(path.join(outDir, 'bin', 'trees_all.bin'), Buffer.from(out.buffer));
    console.log(`trees: ${kept.length} (of ${src.features.length}, alignment trees left out)`);
}

// --- Parks (the "300") ---------------------------------------------------------

// A green space counts for the 300 rule when it is green and shaded enough
// and large enough (criteria of the QGIS "Parcs" style).
const PARK_MIN_VEGETATION = 30; // %
const PARK_MIN_CANOPY = 40;     // %
const PARK_MIN_SURFACE = 5000;  // m²

function prepareParks() {
    const src = JSON.parse(fs.readFileSync(path.join(dataDir, 'parcs_300.geojson'), 'utf8'));
    let qualifying = 0;
    const features = src.features.filter(f => f.geometry).map((f) => {
        const p = f.properties;
        const qualifies = p.pct_vegetation >= PARK_MIN_VEGETATION && p.pct_canopee >= PARK_MIN_CANOPY
            && p.surface_parc >= PARK_MIN_SURFACE;
        qualifying += qualifies ? 1 : 0;
        const parts = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
        const coordinates = parts.map(rings => rings.map(ring => ring.map((xy) => {
            const [lon, lat] = toWgs84(xy.slice(0, 2));
            return [round(lon, 6), round(lat, 6)];
        })));
        return {
            type: 'Feature',
            properties: {
                nom: p.nom || null,
                surface: Math.round(p.surface_parc),
                pct_veg: round(p.pct_vegetation ?? 0, 1),
                pct_canopee: round(p.pct_canopee ?? 0, 1),
                qualifies,
            },
            geometry: { type: 'MultiPolygon', coordinates },
        };
    });
    fs.writeFileSync(path.join(outDir, 'GeoJSON', 'parcs_300.geojson'),
        JSON.stringify({ type: 'FeatureCollection', features }));
    console.log(`parks: ${features.length}, ${qualifying} meeting the 300 criteria`);
}

prepareParks();
prepareNeighbourhoods();
prepareBuildings();
prepareTrees();
