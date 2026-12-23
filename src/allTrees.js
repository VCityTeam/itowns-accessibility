import * as itowns from 'itowns';
import * as THREE from 'three';
import {
    SHAPES, trunkGeometry, trunkMaterial, crownMaterial, shadowGeometry, shadowMaterial, hash,
} from './trees.js';

// Every known tree of the Métropole (Vegestrate "arbres_complets": PCRS
// survey, OpenStreetMap and trees detected by a model on aerial images).
// Alignment trees ("AA") are not in it yet: see scripts/prepare-3-30-300.mjs.
//
// Around 870,000 points: they are loaded once (trees_all.bin, lon/lat pairs,
// see scripts/prepare-3-30-300.mjs), indexed on a grid, and only the trees
// within `radius` of the point the camera looks at are drawn, as instanced
// generic trees. The set is rebuilt when that point moves.
//
// The data has no height nor species: sizes and tints are varied a little,
// deterministically from the tree's index.

const settings = {
    enabled: true,
    radius: 700,       // metres around the look-at point
    maxRange: 6000,    // hidden when the camera is farther than this from the ground point
};

const MAX_TREES = 60000;
const CELL = 0.002; // grid cell, degrees (about 155 m x 220 m)
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos(THREE.MathUtils.degToRad(45.76));
const crownShapes = ['round', 'ovoid', 'cluster', 'round', 'ovoid'];
const crownNames = crownShapes.filter((s, i, all) => all.indexOf(s) === i);

// Loaded trees, shared with the building selection (see buildingSelection.js).
let points = null;  // Float32Array of [lon, lat]
let cells = null;   // grid cell key -> [start, end) in `order`
let order = null;   // tree indices sorted by cell
const cellKey = (ix, iy) => ix * 1e5 + iy;

// Size and crown shape of tree i, deterministic from its index.
export function treeSize(i) {
    const total = 7 + 8 * hash(i, 1);
    const crownBase = total * (0.28 + 0.1 * hash(i, 2));
    const crownHeight = total - crownBase;
    const radius = Math.min(1.6 + 2.6 * hash(i, 3), crownHeight * 0.75);
    const shape = crownNames[Math.floor(hash(i, 4) * crownNames.length)];
    return { total, crownBase, crownHeight, radius, shape };
}

// Trees within `radius` metres of (lon, lat): [{ index, lon, lat }], or []
// while the trees are not loaded.
export function treesNear(lon, lat, radius) {
    const found = [];
    if (!points) {
        return found;
    }
    const ix0 = Math.floor((lon - radius / M_PER_DEG_LON) / CELL);
    const ix1 = Math.floor((lon + radius / M_PER_DEG_LON) / CELL);
    const iy0 = Math.floor((lat - radius / M_PER_DEG_LAT) / CELL);
    const iy1 = Math.floor((lat + radius / M_PER_DEG_LAT) / CELL);
    for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
            const range = cells.get(cellKey(ix, iy));
            if (!range) {
                continue;
            }
            for (let k = range[0]; k < range[1]; k++) {
                const i = order[k];
                const tLon = points[i * 2];
                const tLat = points[i * 2 + 1];
                if (Math.hypot((tLon - lon) * M_PER_DEG_LON, (tLat - lat) * M_PER_DEG_LAT) <= radius) {
                    found.push({ index: i, lon: tLon, lat: tLat });
                }
            }
        }
    }
    return found;
}

// Point of the ground (WGS84 ellipsoid raised to GROUND_ALTITUDE) at the centre
// of the screen, or false when the camera does not look at the ground.
//
// Computed here rather than with view.controls.getLookAtCoordinate(): that
// one is not read-only, it resets itowns' camera rig from the camera, which
// fights the rig while it settles the initial placement on the terrain and
// makes the camera dive at startup.
const GROUND_ALTITUDE = 170; // metres, Lyon
const A = 6378137 + GROUND_ALTITUDE;
const B = 6356752.314245 + GROUND_ALTITUDE;
const rayOrigin = new THREE.Vector3();
const rayDirection = new THREE.Vector3();
function groundTarget(camera, target) {
    // Scale z so that the ellipsoid becomes a sphere of radius A.
    rayOrigin.copy(camera.position).setZ(camera.position.z * (A / B));
    camera.getWorldDirection(rayDirection);
    rayDirection.setZ(rayDirection.z * (A / B));
    const a = rayDirection.lengthSq();
    const b = 2 * rayOrigin.dot(rayDirection);
    const c = rayOrigin.lengthSq() - A * A;
    const disc = b * b - 4 * a * c;
    if (disc < 0) {
        return false;
    }
    const t = (-b - Math.sqrt(disc)) / (2 * a);
    if (t < 0) {
        return false;
    }
    target.copy(rayOrigin).addScaledVector(rayDirection, t);
    target.z *= B / A;
    return true;
}

export async function addAllTrees(view, gui, url = './layers/bin/trees_all.bin') {
    const data = new Float32Array(await (await fetch(url)).arrayBuffer());
    const count = data.length / 2;

    // Grid index: trees sorted by cell (counting sort).
    const cellOf = i => [Math.floor(data[i * 2] / CELL), Math.floor(data[i * 2 + 1] / CELL)];
    const key = cellKey;
    const grid = new Map(); // key -> [start, end) in `sorted`
    const keys = new Float64Array(count);
    for (let i = 0; i < count; i++) {
        const [ix, iy] = cellOf(i);
        keys[i] = key(ix, iy);
        grid.set(keys[i], (grid.get(keys[i]) || 0) + 1);
    }
    let offset = 0;
    grid.forEach((n, k) => {
        grid.set(k, [offset, offset]);
        offset += n;
    });
    const sorted = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
        const range = grid.get(keys[i]);
        sorted[range[1]++] = i;
    }
    points = data;
    cells = grid;
    order = sorted;

    // One instanced mesh per crown shape, plus trunks and contact shadows.
    // Positions are relative to `group`, placed at the look-at point with
    // east/north/up axes (float32 instance matrices cannot hold geocentric
    // coordinates precisely).
    const group = new THREE.Group();
    group.name = 'all trees';
    const crowns = crownNames.map((name) => {
        const mesh = new THREE.InstancedMesh(SHAPES[name].geometry, crownMaterial, MAX_TREES);
        mesh.userData.shape = name;
        return mesh;
    });
    const trunks = new THREE.InstancedMesh(trunkGeometry, trunkMaterial, MAX_TREES);
    const shadows = new THREE.InstancedMesh(shadowGeometry, shadowMaterial, MAX_TREES);
    [...crowns, trunks, shadows].forEach((mesh) => {
        mesh.count = 0;
        mesh.frustumCulled = false; // bounds change with every rebuild
        group.add(mesh);
    });
    group.matrixAutoUpdate = false;
    view.scene.add(group);

    const origin = new THREE.Vector3();
    const east = new THREE.Vector3();
    const north = new THREE.Vector3();
    const up = new THREE.Vector3();
    const geo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const ecef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    const world = new THREE.Vector3();
    const local = new THREE.Vector3();
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const rotation = new THREE.Quaternion();
    const identity = new THREE.Quaternion();
    const zAxis = new THREE.Vector3(0, 0, 1);
    const color = new THREE.Color();

    let center = null; // [lon, lat] of the current set
    let missingElevation = false;
    let lastBuild = 0;

    function build(lon, lat) {
        center = [lon, lat];
        lastBuild = performance.now();
        missingElevation = false;

        geo.setFromValues(lon, lat, 0);
        const ground = itowns.DEMUtils.getElevationValueAt(view.tileLayer, geo);
        geo.altitude = ground ?? 0;
        geo.as(view.referenceCrs, ecef);
        origin.set(ecef.x, ecef.y, ecef.z);
        up.copy(origin).normalize();
        east.set(-origin.y, origin.x, 0).normalize();
        north.crossVectors(up, east);
        group.matrix.makeBasis(east, north, up).setPosition(origin);
        group.updateMatrixWorld(true);

        // Trees within the radius (MAX_TREES is only a safety cap).
        const r = settings.radius;
        const ix0 = Math.floor((lon - r / M_PER_DEG_LON) / CELL);
        const ix1 = Math.floor((lon + r / M_PER_DEG_LON) / CELL);
        const iy0 = Math.floor((lat - r / M_PER_DEG_LAT) / CELL);
        const iy1 = Math.floor((lat + r / M_PER_DEG_LAT) / CELL);
        const counts = new Map(crowns.map(m => [m, 0]));
        let n = 0;
        let lastElevation = ground ?? 0;
        for (let ix = ix0; ix <= ix1 && n < MAX_TREES; ix++) {
            for (let iy = iy0; iy <= iy1 && n < MAX_TREES; iy++) {
                const range = cells.get(key(ix, iy));
                if (!range) {
                    continue;
                }
                for (let k = range[0]; k < range[1] && n < MAX_TREES; k++) {
                    const i = order[k];
                    const tLon = points[i * 2];
                    const tLat = points[i * 2 + 1];
                    if (Math.hypot((tLon - lon) * M_PER_DEG_LON, (tLat - lat) * M_PER_DEG_LAT) > r) {
                        continue;
                    }
                    geo.setFromValues(tLon, tLat, 0);
                    const elevation = itowns.DEMUtils.getElevationValueAt(view.tileLayer, geo);
                    if (elevation === undefined) {
                        missingElevation = true;
                    } else {
                        lastElevation = elevation;
                    }
                    geo.altitude = lastElevation;
                    geo.as(view.referenceCrs, ecef);
                    world.set(ecef.x, ecef.y, ecef.z).sub(origin);
                    local.set(world.dot(east), world.dot(north), world.dot(up) - 0.5);

                    const { crownBase, crownHeight, radius, shape } = treeSize(i);
                    const crown = crowns[crownNames.indexOf(shape)];
                    const slot = counts.get(crown);
                    counts.set(crown, slot + 1);

                    rotation.setFromAxisAngle(zAxis, hash(i, 5) * Math.PI * 2);
                    position.set(local.x, local.y, local.z + crownBase);
                    scale.set(radius, radius, crownHeight);
                    crown.setMatrixAt(slot, matrix.compose(position, rotation, scale));
                    const [h, s, l] = SHAPES[crown.userData.shape].hsl;
                    color.setHSL(
                        h + (hash(i, 6) - 0.5) * 0.05,
                        THREE.MathUtils.clamp(s + (hash(i, 7) - 0.5) * 0.14, 0, 1),
                        THREE.MathUtils.clamp(l + (hash(i, 8) - 0.5) * 0.1, 0, 1));
                    crown.setColorAt(slot, color);

                    const trunkRadius = 0.15 + 0.12 * hash(i, 9);
                    position.set(local.x, local.y, local.z);
                    scale.set(trunkRadius, trunkRadius, crownBase + crownHeight * 0.3);
                    trunks.setMatrixAt(n, matrix.compose(position, identity, scale));

                    position.set(local.x, local.y, local.z + 0.2);
                    scale.setScalar(radius * 1.15);
                    shadows.setMatrixAt(n, matrix.compose(position, identity, scale));
                    n++;
                }
            }
        }
        crowns.forEach((mesh) => {
            mesh.count = counts.get(mesh);
            mesh.instanceMatrix.needsUpdate = true;
            if (mesh.instanceColor) {
                mesh.instanceColor.needsUpdate = true;
            }
        });
        [trunks, shadows].forEach((mesh) => {
            mesh.count = n;
            mesh.instanceMatrix.needsUpdate = true;
        });
    }

    const target = new THREE.Vector3();
    const targetCoord = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    const wgs = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    view.addFrameRequester(itowns.MAIN_LOOP_EVENTS.BEFORE_RENDER, () => {
        if (!settings.enabled || !groundTarget(view.camera3D, target)) {
            group.visible = false;
            return;
        }
        const range = view.camera3D.position.distanceTo(target);
        group.visible = range < settings.maxRange;
        if (!group.visible) {
            return;
        }
        targetCoord.setFromVector3(target).as('EPSG:4326', wgs);
        const moved = center
            ? Math.hypot((wgs.longitude - center[0]) * M_PER_DEG_LON, (wgs.latitude - center[1]) * M_PER_DEG_LAT)
            : Infinity;
        const now = performance.now();
        if (moved > settings.radius / 6) {
            build(wgs.longitude, wgs.latitude);
            view.notifyChange();
        } else if (missingElevation && now - lastBuild > 1500) {
            // Terrain tiles were still loading: place the trees again.
            build(center[0], center[1]);
            view.notifyChange();
        }
        if (missingElevation) {
            setTimeout(() => view.notifyChange(), 1600);
        }
    });

    const folder = gui.addFolder('All trees (Vegestrate)');
    folder.add(settings, 'enabled').name('Show').onChange(() => view.notifyChange());
    folder.add(settings, 'radius', 100, 2000, 50).name('Radius (m)').onChange(() => {
        center = null; // rebuild
        view.notifyChange();
    });
    folder.add(settings, 'maxRange', 500, 15000, 500).name('Max camera range (m)')
        .onChange(() => view.notifyChange());
    view.notifyChange();
}
