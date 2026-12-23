import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { createLitMaterial } from './shading.js';

// Shared low-poly tree silhouettes (crown shapes, trunk, contact shadow) used
// by the Vegestrate tree layer (see allTrees.js).
//
// Every crown geometry is built in a unit frame: radius 1, from z = 0 (base of
// the crown) to z = 1 (top), z up. Instances scale it to the tree's crown
// radius and crown height. Each crown stays around 100-250 triangles.

// --- Crown shapes ---------------------------------------------------------

// Revolve a (radius, height) profile around the vertical axis.
function latheCrown(profile, segments = 8) {
    const points = profile.map(([r, h]) => new THREE.Vector2(r, h));
    const geometry = new THREE.LatheGeometry(points, segments);
    geometry.rotateX(Math.PI / 2); // lathe axis Y -> Z (up in the tile frame)
    return geometry;
}

// A few overlapping blobs: irregular, airy crowns (ash, oak, cherry...).
function clusterCrown() {
    const blobs = [
        [0, 0, 0.55, 0.62],
        [0.42, 0.18, 0.42, 0.5],
        [-0.38, 0.25, 0.4, 0.48],
        [0.05, -0.42, 0.38, 0.5],
    ].map(([x, y, z, r]) => {
        const g = new THREE.IcosahedronGeometry(r, 1);
        g.translate(x, y, z);
        return g;
    });
    const geometry = mergeGeometries(blobs);
    // Normalise into the unit frame.
    geometry.computeBoundingBox();
    const box = geometry.boundingBox;
    const radius = Math.max(-box.min.x, box.max.x, -box.min.y, box.max.y);
    geometry.translate(0, 0, -box.min.z);
    geometry.scale(1 / radius, 1 / radius, 1 / (box.max.z - box.min.z));
    return geometry;
}

// `heightRatio` caps the crown height relative to its radius, `radiusRatio`
// caps the radius relative to the crown height: that is what makes a cone
// pointed, a parasol flat or a fastigiate tree narrow, whatever the data says.
export const SHAPES = {
    round: { // plane tree, maple, hackberry, elm...
        geometry: latheCrown([[0, 0], [0.62, 0.04], [0.93, 0.2], [1, 0.45], [0.92, 0.7], [0.62, 0.92], [0, 1]]),
        hsl: [0.27, 0.42, 0.3],
    },
    ovoid: { // lime, sweetgum, hornbeam, birch...: egg shape, narrower top
        geometry: latheCrown([[0, 0], [0.7, 0.07], [0.98, 0.28], [0.95, 0.5], [0.74, 0.73], [0.38, 0.92], [0, 1]]),
        hsl: [0.21, 0.45, 0.34],
        heightRatio: 2.4,
    },
    parasol: { // pagoda tree, honey locust, silk tree...: flat, spreading
        geometry: latheCrown([[0, 0], [0.86, 0.04], [1, 0.3], [0.88, 0.62], [0.5, 0.9], [0, 1]]),
        hsl: [0.22, 0.38, 0.36],
        heightRatio: 0.85,
    },
    cone: { // cedar, metasequoia, ornamental pear...: pointed
        geometry: latheCrown([[0, 0], [1, 0.07], [0.78, 0.32], [0.48, 0.62], [0.2, 0.86], [0, 1]]),
        hsl: [0.36, 0.4, 0.22],
        radiusRatio: 0.45,
    },
    columnar: { // fastigiate varieties: narrow and tall
        geometry: latheCrown([[0, 0], [0.8, 0.05], [1, 0.28], [0.96, 0.6], [0.55, 0.88], [0, 1]], 7),
        hsl: [0.28, 0.4, 0.28],
        radiusRatio: 0.24,
    },
    cluster: { // ash, oak, cherry, apple...: irregular
        geometry: clusterCrown(),
        hsl: [0.25, 0.4, 0.31],
    },
};

// --- Shared resources -------------------------------------------------------

export const trunkGeometry = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
trunkGeometry.rotateX(Math.PI / 2);
trunkGeometry.translate(0, 0, 0.5); // base at z = 0
export const trunkMaterial = createLitMaterial({ color: 0x6b4a2f });
export const crownMaterial = createLitMaterial({ color: 0xffffff }); // tinted per instance

function radialShadowTexture() {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, '#fff');
    gradient.addColorStop(0.5, '#aaa');
    gradient.addColorStop(1, '#000');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    return new THREE.CanvasTexture(canvas);
}
export const shadowGeometry = new THREE.CircleGeometry(1, 16);
export const shadowMaterial = new THREE.MeshBasicMaterial({
    color: 0x000000,
    alphaMap: radialShadowTexture(),
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
});

// Deterministic pseudo-random numbers from the tree's index, so a tree keeps
// its rotation and tint when it is drawn again.
export function hash(seed, salt) {
    let h = (seed * 374761393 + salt * 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
