import * as itowns from 'itowns';
import * as THREE from 'three';
import { Earcut } from 'three/src/extras/Earcut.js';
import { createLitMaterial } from './shading.js';
import { insetRing, M_PER_DEG_LAT, M_PER_DEG_LON } from './geoRings.js';

// The parks that count for the "300" of the 3-30-300 rule (parcs_300.geojson,
// `qualifies`: vegetation >= 30 %, canopy >= 40 %, area >= 5000 m², see
// scripts/prepare-3-30-300.mjs), drawn as a raised lawn: a slab LAWN_HEIGHT
// above the terrain with a procedural grass texture, a darker edge, and a soft
// shadow band on the ground around it.
//
// Everything is built from the GeoJSON (no itowns layer): the lawn top is cut
// on a regular grid (see addLawnTop), so that it follows the terrain inside
// large parks instead of stretching flat between the boundary points. Each vertex keeps its longitude/latitude and its height
// above the ground, and is draped on the terrain loaded near the camera every
// couple of seconds.
//
// The other green spaces are left to a light ground tint (see index.js).

const LAWN_HEIGHT = 1.2;      // metres above the terrain
const SKIRT_DEPTH = 1.5;      // metres below the terrain (hides mismatches)
const SHADOW_WIDTH = 7;       // metres around the park
const SHADOW_HEIGHT = 0.25;   // metres above the terrain
const GRID_STEP = 30;         // metres, cells of the lawn top
const DRAPE_DISTANCE = 8000;  // metres from the camera
const DEFAULT_GROUND = 170;   // metres, until the terrain is loaded

const LAWN_COLOR = new THREE.Color('#62b84c');
const EDGE_COLOR = new THREE.Color('#3b6e2c');

const settings = {
    visible: true,
    shadow: true,
    opacity: 0.72, // lets the aerial image (paths, ponds) show through the grass
};

// Lit material with a grass pattern: value noise at a few scales, in metres,
// from the vertex position (relative to the local origin).
function grassMaterial() {
    // Double-sided: the triangulation and the ring directions do not give a
    // consistent winding; three.js flips the normal of back faces.
    const material = createLitMaterial({ vertexColors: true, side: THREE.DoubleSide });
    const previous = material.onBeforeCompile;
    material.onBeforeCompile = (shader, renderer) => {
        previous?.(shader, renderer);
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `#include <common>
varying vec3 vGrassPos;`)
            .replace('#include <begin_vertex>', `#include <begin_vertex>
vGrassPos = position;`);
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>
varying vec3 vGrassPos;
float grassHash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float grassNoise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(grassHash(i + vec3(0, 0, 0)), grassHash(i + vec3(1, 0, 0)), f.x),
                   mix(grassHash(i + vec3(0, 1, 0)), grassHash(i + vec3(1, 1, 0)), f.x), f.y),
               mix(mix(grassHash(i + vec3(0, 0, 1)), grassHash(i + vec3(1, 0, 1)), f.x),
                   mix(grassHash(i + vec3(0, 1, 1)), grassHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}`)
            .replace('#include <color_fragment>', `#include <color_fragment>
float grass = grassNoise(vGrassPos * 0.04) * 0.5
    + grassNoise(vGrassPos * 0.2) * 0.3
    + grassNoise(vGrassPos * 1.1) * 0.2;
diffuseColor.rgb *= 0.75 + 0.5 * grass;`);
    };
    material.customProgramCacheKey = () => 'lit-srgb-grass';
    material.transparent = true;
    material.opacity = settings.opacity;
    material.polygonOffset = true;
    material.polygonOffsetFactor = -1;
    material.polygonOffsetUnits = -2;
    return material;
}

const shadowMaterial = new THREE.ShaderMaterial({
    vertexShader: /* glsl */`
        #include <common>
        #include <logdepthbuf_pars_vertex>
        attribute float aAlpha;
        varying float vAlpha;
        void main() {
            vAlpha = aAlpha;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            #include <logdepthbuf_vertex>
        }`,
    fragmentShader: /* glsl */`
        #include <common>
        #include <logdepthbuf_pars_fragment>
        varying float vAlpha;
        void main() {
            #include <logdepthbuf_fragment>
            gl_FragColor = vec4(0.0, 0.0, 0.0, vAlpha * vAlpha);
        }`,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
});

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

// Convex polygon clipped to the rectangle [x0, x1] x [y0, y1]
// (Sutherland-Hodgman).
function clipToRect(points, x0, y0, x1, y1) {
    const planes = [
        [p => p[0] >= x0, (a, b) => (x0 - a[0]) / (b[0] - a[0])],
        [p => p[0] <= x1, (a, b) => (x1 - a[0]) / (b[0] - a[0])],
        [p => p[1] >= y0, (a, b) => (y0 - a[1]) / (b[1] - a[1])],
        [p => p[1] <= y1, (a, b) => (y1 - a[1]) / (b[1] - a[1])],
    ];
    let out = points;
    for (const [inside, cut] of planes) {
        const input = out;
        out = [];
        for (let i = 0; i < input.length; i++) {
            const a = input[i];
            const b = input[(i + 1) % input.length];
            if (inside(a)) {
                out.push(a);
            }
            if (inside(a) !== inside(b)) {
                const t = cut(a, b);
                out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            }
        }
        if (out.length < 3) {
            return [];
        }
    }
    return out;
}

// Top of a lawn, without long thin triangles (they streak the shading and
// cannot follow the terrain): on a GRID_STEP grid, the cells entirely inside
// the park are two triangles; the cells crossed by the park's limits take the
// park's triangulation (earcut on its rings) clipped to the cell.
function addLawnTop(lawn, polygon) {
    const metric = polygon.map(ring => ring.slice(0, -1).map(([lon, lat]) => [lon * M_PER_DEG_LON, lat * M_PER_DEG_LAT]));
    const S = GRID_STEP;
    const cellOf = v => Math.floor(v / S);
    const vertex = ([x, y]) => lawn.add(x / M_PER_DEG_LON, y / M_PER_DEG_LAT, LAWN_HEIGHT,
        LAWN_COLOR.r, LAWN_COLOR.g, LAWN_COLOR.b);

    // Cells crossed by a ring.
    const boundary = new Set();
    const key = (i, j) => `${i},${j}`;
    metric.forEach(ring => ring.forEach((a, k) => {
        const b = ring[(k + 1) % ring.length];
        const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (S / 10)));
        for (let t = 0; t <= steps; t++) {
            boundary.add(key(cellOf(a[0] + (b[0] - a[0]) * t / steps), cellOf(a[1] + (b[1] - a[1]) * t / steps)));
        }
    }));

    // Inside cells: two triangles on shared corners.
    let i0 = Infinity;
    let j0 = Infinity;
    let i1 = -Infinity;
    let j1 = -Infinity;
    metric[0].forEach(([x, y]) => {
        i0 = Math.min(i0, cellOf(x));
        j0 = Math.min(j0, cellOf(y));
        i1 = Math.max(i1, cellOf(x));
        j1 = Math.max(j1, cellOf(y));
    });
    const corners = new Map();
    const corner = (i, j) => {
        const k = key(i, j);
        if (!corners.has(k)) {
            corners.set(k, vertex([i * S, j * S]));
        }
        return corners.get(k);
    };
    for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
            if (boundary.has(key(i, j))) {
                continue;
            }
            const center = [(i + 0.5) * S, (j + 0.5) * S];
            if (!insideRing(center, metric[0]) || metric.slice(1).some(h => insideRing(center, h))) {
                continue;
            }
            const a = corner(i, j);
            const b = corner(i + 1, j);
            const c = corner(i + 1, j + 1);
            const d = corner(i, j + 1);
            lawn.index.push(a, b, c, a, c, d);
        }
    }

    // Boundary cells: the park's triangles clipped to the cell.
    const flat = [];
    const holes = [];
    metric.forEach((ring, r) => {
        if (r > 0) {
            holes.push(flat.length / 2);
        }
        ring.forEach(([x, y]) => flat.push(x, y));
    });
    const triangles = Earcut.triangulate(flat, holes, 2);
    const p = k => [flat[k * 2], flat[k * 2 + 1]];
    for (let t = 0; t < triangles.length; t += 3) {
        const tri = [p(triangles[t]), p(triangles[t + 1]), p(triangles[t + 2])];
        const ci0 = cellOf(Math.min(tri[0][0], tri[1][0], tri[2][0]));
        const ci1 = cellOf(Math.max(tri[0][0], tri[1][0], tri[2][0]));
        const cj0 = cellOf(Math.min(tri[0][1], tri[1][1], tri[2][1]));
        const cj1 = cellOf(Math.max(tri[0][1], tri[1][1], tri[2][1]));
        for (let i = ci0; i <= ci1; i++) {
            for (let j = cj0; j <= cj1; j++) {
                if (!boundary.has(key(i, j))) {
                    continue;
                }
                const piece = clipToRect(tri, i * S, j * S, (i + 1) * S, (j + 1) * S);
                if (piece.length < 3) {
                    continue;
                }
                const ids = piece.map(vertex);
                for (let k = 1; k + 1 < ids.length; k++) {
                    lawn.index.push(ids[0], ids[k], ids[k + 1]);
                }
            }
        }
    }
}

// Accumulates draped vertices: each has a longitude/latitude and a height
// above the terrain.
class DrapedBuffer {
    constructor() {
        this.lonLat = [];
        this.height = [];
        this.extra = []; // colour (lawn) or alpha (shadow)
        this.index = [];
    }

    add(lon, lat, height, ...extra) {
        this.lonLat.push(lon, lat);
        this.height.push(height);
        this.extra.push(...extra);
        return this.height.length - 1;
    }
}

export async function addParks300(view, gui, url = './layers/GeoJSON/parcs_300.geojson') {
    const geojson = await (await fetch(url)).json();
    const parks = geojson.features.filter(f => f.properties.qualifies);

    const lawn = new DrapedBuffer();
    const shadow = new DrapedBuffer();

    parks.forEach((f) => {
        f.geometry.coordinates.forEach((polygon) => {
            if (polygon[0].length < 4) {
                return;
            }
            addLawnTop(lawn, polygon);

            // Edge (darker skirt down into the terrain) and shadow band, per ring.
            polygon.forEach((ring, r) => {
                const outer = insetRing(ring, -SHADOW_WIDTH, r > 0);
                let previous = null;
                ring.forEach(([lon, lat], i) => {
                    const top = lawn.add(lon, lat, LAWN_HEIGHT, EDGE_COLOR.r, EDGE_COLOR.g, EDGE_COLOR.b);
                    const bottom = lawn.add(lon, lat, -SKIRT_DEPTH, EDGE_COLOR.r, EDGE_COLOR.g, EDGE_COLOR.b);
                    const inner = shadow.add(lon, lat, SHADOW_HEIGHT, 0.55);
                    const far = shadow.add(outer[i][0], outer[i][1], SHADOW_HEIGHT, 0);
                    if (previous) {
                        lawn.index.push(previous.top, top, previous.bottom, top, bottom, previous.bottom);
                        shadow.index.push(previous.inner, inner, previous.far, inner, far, previous.far);
                    }
                    previous = { top, bottom, inner, far };
                });
            });
        });
    });

    // Local origin: centre of the parks.
    let lonSum = 0;
    let latSum = 0;
    const n = lawn.height.length;
    for (let i = 0; i < n; i++) {
        lonSum += lawn.lonLat[i * 2];
        latSum += lawn.lonLat[i * 2 + 1];
    }
    const geo = new itowns.Coordinates('EPSG:4326', lonSum / n, latSum / n, 0);
    const ecef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    geo.as(view.referenceCrs, ecef);
    const origin = new THREE.Vector3(ecef.x, ecef.y, ecef.z);

    const group = new THREE.Group();
    group.name = 'parks 300';
    group.position.copy(origin);
    view.scene.add(group);

    // Geometry + draping data of a buffer.
    function build(buffer, material, extraName, extraSize) {
        const count = buffer.height.length;
        const lonLat = Float64Array.from(buffer.lonLat);
        const height = Float32Array.from(buffer.height);
        const ground = new Float64Array(count * 6); // altitude-0 point + normal
        for (let i = 0; i < count; i++) {
            const lon = lonLat[i * 2];
            const lat = lonLat[i * 2 + 1];
            geo.setFromValues(lon, lat, 0).as(view.referenceCrs, ecef);
            const lonR = THREE.MathUtils.degToRad(lon);
            const latR = THREE.MathUtils.degToRad(lat);
            ground.set([ecef.x, ecef.y, ecef.z,
                Math.cos(latR) * Math.cos(lonR), Math.cos(latR) * Math.sin(lonR), Math.sin(latR)], i * 6);
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
        geometry.setAttribute(extraName, new THREE.BufferAttribute(Float32Array.from(buffer.extra), extraSize));
        geometry.setIndex(buffer.index);
        const mesh = new THREE.Mesh(geometry, material);
        group.add(mesh);
        return { mesh, geometry, count, lonLat, height, ground, elevation: new Float32Array(count).fill(NaN) };
    }
    const lawnMesh = build(lawn, grassMaterial(), 'color', 3);
    const shadowMesh = build(shadow, shadowMaterial, 'aAlpha', 1);
    shadowMesh.mesh.renderOrder = 5;
    // itowns does not update the scene's matrices automatically.
    group.updateMatrixWorld(true);

    function setVertex(part, i, elevation) {
        const { ground, height, geometry } = part;
        const o = i * 6;
        const h = elevation + height[i];
        geometry.attributes.position.setXYZ(i,
            ground[o] + ground[o + 3] * h - origin.x,
            ground[o + 1] + ground[o + 4] * h - origin.y,
            ground[o + 2] + ground[o + 5] * h - origin.z);
    }
    // Lawn top facing straight up (the local vertical): the triangulation
    // makes long thin triangles whose computed normals would streak the
    // shading. The edges keep computed normals.
    const isTop = Uint8Array.from(lawn.height, (h, i) => (h === LAWN_HEIGHT && lawn.extra[i * 3] === LAWN_COLOR.r ? 1 : 0));
    function computeLawnNormals() {
        const { geometry, ground, count } = lawnMesh;
        geometry.computeVertexNormals();
        const normal = geometry.attributes.normal;
        for (let i = 0; i < count; i++) {
            if (isTop[i]) {
                normal.setXYZ(i, ground[i * 6 + 3], ground[i * 6 + 4], ground[i * 6 + 5]);
            }
        }
        normal.needsUpdate = true;
    }
    [lawnMesh, shadowMesh].forEach((part) => {
        for (let i = 0; i < part.count; i++) {
            setVertex(part, i, DEFAULT_GROUND);
        }
        part.geometry.computeBoundingSphere();
    });
    computeLawnNormals();

    // Re-drape the vertices near the camera on the terrain loaded now.
    const probe = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const cameraGeo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const cameraEcef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    function drape() {
        const p = view.camera3D.position;
        cameraEcef.setFromValues(p.x, p.y, p.z).as('EPSG:4326', cameraGeo);
        let changed = false;
        [lawnMesh, shadowMesh].forEach((part) => {
            const { lonLat, elevation, geometry, count } = part;
            let partChanged = false;
            for (let i = 0; i < count; i++) {
                const dLon = (lonLat[i * 2] - cameraGeo.longitude) * M_PER_DEG_LON;
                const dLat = (lonLat[i * 2 + 1] - cameraGeo.latitude) * M_PER_DEG_LAT;
                if (dLon * dLon + dLat * dLat > DRAPE_DISTANCE * DRAPE_DISTANCE) {
                    continue;
                }
                probe.setFromValues(lonLat[i * 2], lonLat[i * 2 + 1], 0);
                const e = itowns.DEMUtils.getElevationValueAt(view.tileLayer, probe);
                if (e === undefined || Math.abs(e - elevation[i]) < 0.2) {
                    continue;
                }
                elevation[i] = e;
                setVertex(part, i, e);
                partChanged = true;
            }
            if (partChanged) {
                geometry.attributes.position.needsUpdate = true;
                if (part === lawnMesh) {
                    computeLawnNormals();
                }
                changed = true;
            }
        });
        if (changed) {
            view.notifyChange();
        }
    }
    drape();
    setInterval(() => {
        if (group.visible) {
            drape();
        }
    }, 2000);

    const folder = gui.addFolder('Parks 300 (lawns)');
    folder.add(group, 'visible').name('Visible').onChange(() => view.notifyChange());
    folder.add(settings, 'opacity', 0.2, 1, 0.02).name('Lawn opacity').onChange((value) => {
        lawnMesh.mesh.material.opacity = value;
        view.notifyChange();
    });
    folder.add(settings, 'shadow').name('Shadow').onChange((value) => {
        shadowMesh.mesh.visible = value;
        view.notifyChange();
    });
    view.notifyChange();
    console.info(`parks 300: ${parks.length} parks, ${lawnMesh.count} lawn vertices`);
}
