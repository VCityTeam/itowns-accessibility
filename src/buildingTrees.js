import * as itowns from 'itowns';
import * as THREE from 'three';

// The "3" of the 3-30-300 rule: how many trees can be seen from each building
// (Vegestrate analysis, batiments_nb_arbres_visibles_mdl.gpkg). The building
// walls take the colour of the building's class; the roofs are left to the
// park isochrones (the "300", see roofTint.js).
//
// The analysis used an older BD TOPO, whose ids differ from the live WFS, so
// buildings are matched by position: buildings_3.bin holds the centre of each
// analysed building's bounding box (see scripts/prepare-3-30-300.mjs), and
// each WFS building takes the class of the analysed building whose centre is
// nearest to its own, within MATCH_DISTANCE.

export const TREE_CLASSES = [
    { min: 3, color: '#63ab97', label: '3 visible trees or more' },
    { min: 1, color: '#eace7b', label: '1 or 2 trees' },
    { min: 0, color: '#c97a7a', label: 'No tree' },
];
export const NO_DATA_COLOR = '#b9b9b9';

const MATCH_DISTANCE = 3; // metres
const CELL = 0.0005; // grid cell, degrees (about 40 m x 55 m)
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos(THREE.MathUtils.degToRad(45.76));

const classColors = TREE_CLASSES.map(c => new THREE.Color(c.color));
const noDataColor = new THREE.Color(NO_DATA_COLOR);

let data = null; // Float32Array of [lon, lat, count]
const grid = new Map(); // cell key -> building indices
const pending = []; // meshes created before the data was loaded
const geometries = new Set(); // recoloured building geometries
let wallMode = 'trees'; // 'trees' or 'usage'
let view = null;

const cellKey = (ix, iy) => ix * 1e6 + iy;

function buildGrid() {
    for (let i = 0; i < data.length / 3; i++) {
        const key = cellKey(Math.floor(data[i * 3] / CELL), Math.floor(data[i * 3 + 1] / CELL));
        let cell = grid.get(key);
        if (!cell) {
            cell = [];
            grid.set(key, cell);
        }
        cell.push(i);
    }
}

// Visible tree count of the analysed building nearest to (lon, lat), or -1
// (also -1 while the analysis is not loaded).
export function treesAt(lon, lat) {
    if (!data) {
        return -1;
    }
    const ix = Math.floor(lon / CELL);
    const iy = Math.floor(lat / CELL);
    let best = -1;
    let bestDistance = MATCH_DISTANCE;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            const cell = grid.get(cellKey(ix + dx, iy + dy));
            if (!cell) {
                continue;
            }
            for (const i of cell) {
                const d = Math.hypot((data[i * 3] - lon) * M_PER_DEG_LON, (data[i * 3 + 1] - lat) * M_PER_DEG_LAT);
                if (d < bestDistance) {
                    bestDistance = d;
                    best = data[i * 3 + 2];
                }
            }
        }
    }
    return best;
}

function colorOf(count) {
    if (count < 0) {
        return noDataColor;
    }
    return classColors[TREE_CLASSES.findIndex(c => count >= c.min)];
}

// CRS of the vertices once moved by the collection matrix: geocentric on a
// globe, otherwise projected or geographic.
function crsOf(x, y, z) {
    if (Math.abs(z) > 1e5) {
        return 'EPSG:4978';
    }
    return Math.abs(x) > 360 ? 'EPSG:3857' : 'EPSG:4326';
}

const matrix = new THREE.Matrix4();
const vertex = new THREE.Vector3();
const lonLat = new itowns.Coordinates('EPSG:4326', 0, 0, 0);

// Builds the "3" colours of an extruded building mesh made by itowns'
// Feature2Mesh: vertices [0, n/2) are the base of the walls, [n/2, n) the top
// (base half as bright), one batchId per building.
function computeTreeColors(mesh, collectionGroup) {
    const geometry = mesh.geometry;
    const position = geometry.attributes.position;
    const batchId = geometry.attributes.batchId;
    const colorAttribute = geometry.attributes.color;
    const half = position.count / 2;

    // Local -> collection CRS (the group above the meshes carries the
    // collection's position, rotation and scale).
    matrix.identity();
    for (let o = mesh; o && o !== collectionGroup.parent; o = o.parent) {
        o.updateMatrix();
        matrix.premultiply(o.matrix);
    }

    // Bounding box of each building's base, in longitude/latitude.
    const boxes = new Map();
    let crs = null;
    const coord = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    for (let i = 0; i < half; i++) {
        vertex.fromBufferAttribute(position, i).applyMatrix4(matrix);
        if (!crs) {
            crs = crsOf(vertex.x, vertex.y, vertex.z);
            coord.setCrs(crs);
        }
        coord.setFromValues(vertex.x, vertex.y, vertex.z).as('EPSG:4326', lonLat);
        const id = batchId.getX(i);
        let box = boxes.get(id);
        if (!box) {
            box = [Infinity, Infinity, -Infinity, -Infinity];
            boxes.set(id, box);
        }
        box[0] = Math.min(box[0], lonLat.longitude);
        box[1] = Math.min(box[1], lonLat.latitude);
        box[2] = Math.max(box[2], lonLat.longitude);
        box[3] = Math.max(box[3], lonLat.latitude);
    }

    const colors = new Map();
    boxes.forEach((box, id) => {
        colors.set(id, colorOf(treesAt((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)));
    });

    const treeColors = new colorAttribute.array.constructor(colorAttribute.array.length);
    const max = colorAttribute.normalized ? 255 : 1;
    for (let i = 0; i < half; i++) {
        const c = colors.get(batchId.getX(i));
        // Base of the wall half as bright, like itowns does.
        treeColors[i * 3] = c.r * max * 0.5;
        treeColors[i * 3 + 1] = c.g * max * 0.5;
        treeColors[i * 3 + 2] = c.b * max * 0.5;
        const t = (i + half) * 3;
        treeColors[t] = c.r * max;
        treeColors[t + 1] = c.g * max;
        treeColors[t + 2] = c.b * max;
    }
    geometry.userData.usageColors = colorAttribute.array.slice();
    geometry.userData.treeColors = treeColors;
}

function applyMode(geometry) {
    const colors = wallMode === 'trees' ? geometry.userData.treeColors : geometry.userData.usageColors;
    geometry.attributes.color.array.set(colors);
    geometry.attributes.color.needsUpdate = true;
}

function processMesh(featureMesh) {
    const collectionGroup = featureMesh.meshes?.parent;
    featureMesh.traverse((obj) => {
        const geometry = obj.geometry;
        if (!obj.isMesh || !geometry?.attributes.batchId || !geometry.attributes.color
            || geometry.userData.treeColors) {
            return;
        }
        computeTreeColors(obj, collectionGroup || featureMesh);
        geometries.add(geometry);
        geometry.addEventListener('dispose', () => geometries.delete(geometry));
        applyMode(geometry);
    });
}

// To call from the building layer's onMeshCreated.
export function colorBuildingByTrees(featureMesh) {
    if (data) {
        processMesh(featureMesh);
    } else {
        pending.push(featureMesh);
    }
}

export async function loadBuildingTrees(v, url = './layers/bin/buildings_3.bin') {
    view = v;
    data = new Float32Array(await (await fetch(url)).arrayBuffer());
    buildGrid();
    pending.splice(0).forEach(processMesh);
    view.notifyChange();
}

// 'trees': walls coloured by visible trees; 'usage': original colours.
export function setWallMode(mode) {
    wallMode = mode;
    geometries.forEach(applyMode);
    view?.notifyChange();
}
