import * as itowns from 'itowns';
import * as THREE from 'three';
import { insetRing, M_PER_DEG_LAT, M_PER_DEG_LON } from './geoRings.js';

// Light curtain along the limits of the neighbourhoods (the "30"), in the
// colour of each neighbourhood's canopy class: bright at the foot, fading
// upwards, blended additively.
//
// Built directly from the GeoJSON rings (no itowns layer): each ring becomes a
// strip of quads. Neighbouring neighbourhoods share their limits, so each
// curtain is pulled INSET metres inside its own neighbourhood: the two
// colours stand side by side instead of adding up.
//
// Positions are relative to a local origin (float32 precision). The foot of
// the curtain is draped on the loaded terrain every couple of seconds, near
// the camera only.

const INSET = 3;              // metres inside the neighbourhood
const BASE_BELOW_GROUND = 3;  // metres, hides small terrain mismatches
const DRAPE_DISTANCE = 8000;  // metres from the camera
const DEFAULT_GROUND = 170;   // metres, until the terrain is loaded

const settings = {
    visible: true,
    height: 30,
    intensity: 1.0,
};

const uniforms = {
    intensity: { value: settings.intensity },
};

const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */`
        #include <common>
        #include <logdepthbuf_pars_vertex>
        attribute float aGlow;
        attribute vec3 aColor;
        varying float vGlow;
        varying vec3 vColor;
        void main() {
            vGlow = aGlow;
            vColor = aColor;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            #include <logdepthbuf_vertex>
        }`,
    fragmentShader: /* glsl */`
        #include <common>
        #include <logdepthbuf_pars_fragment>
        uniform float intensity;
        varying float vGlow;
        varying vec3 vColor;
        void main() {
            #include <logdepthbuf_fragment>
            // Bright line at the foot, long soft tail upwards.
            float glow = pow(1.0 - vGlow, 1.6) * 0.6 + pow(1.0 - vGlow, 20.0) * 1.4;
            gl_FragColor = vec4(vColor * glow * intensity, 1.0);
        }`,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
});

export async function addNeighbourhoodHalo(view, gui, colorOf, url = './layers/GeoJSON/quartiers_30.geojson') {
    const geojson = await (await fetch(url)).json();

    // Rings, inset, with their colour.
    const rings = [];
    geojson.features.forEach((f) => {
        // Taken as linear: brighter, more luminous glow.
        const color = new THREE.Color().setStyle(colorOf(f.properties), THREE.LinearSRGBColorSpace);
        f.geometry.coordinates.forEach(polygon => polygon.forEach((ring, r) => {
            if (ring.length >= 4) {
                rings.push({ points: insetRing(ring, INSET, r > 0), color });
            }
        }));
    });

    // Local origin: centre of the data.
    let lonSum = 0;
    let latSum = 0;
    let count = 0;
    rings.forEach(({ points }) => points.forEach(([lon, lat]) => {
        lonSum += lon;
        latSum += lat;
        count++;
    }));
    const geo = new itowns.Coordinates('EPSG:4326', lonSum / count, latSum / count, 0);
    const ecef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    geo.as(view.referenceCrs, ecef);
    const origin = new THREE.Vector3(ecef.x, ecef.y, ecef.z);

    // Geometry: two vertices (foot, top) per ring point; per point, the
    // geocentric position at altitude 0 and the ellipsoid normal, for draping.
    const positions = new Float32Array(count * 2 * 3);
    const glow = new Float32Array(count * 2);
    const colors = new Float32Array(count * 2 * 3);
    const ground = new Float64Array(count * 6);
    const lonLat = new Float64Array(count * 2);
    const elevations = new Float32Array(count).fill(NaN);
    const indices = [];
    let v = 0;
    rings.forEach(({ points, color }) => {
        const start = v;
        points.forEach(([lon, lat]) => {
            geo.setFromValues(lon, lat, 0).as(view.referenceCrs, ecef);
            const lonR = THREE.MathUtils.degToRad(lon);
            const latR = THREE.MathUtils.degToRad(lat);
            ground.set([ecef.x, ecef.y, ecef.z,
                Math.cos(latR) * Math.cos(lonR), Math.cos(latR) * Math.sin(lonR), Math.sin(latR)], v * 6);
            lonLat[v * 2] = lon;
            lonLat[v * 2 + 1] = lat;
            glow[v * 2 + 1] = 1;
            color.toArray(colors, v * 6);
            color.toArray(colors, v * 6 + 3);
            v++;
        });
        for (let i = start; i < v - 1; i++) {
            const a = i * 2;
            const b = (i + 1) * 2;
            indices.push(a, b, a + 1, b, b + 1, a + 1);
        }
    });

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'neighbourhood halo';
    mesh.renderOrder = 10; // after opaque and other transparent objects
    mesh.position.copy(origin);
    mesh.updateMatrixWorld(true);
    view.scene.add(mesh);

    // Place every point at its elevation (DEFAULT_GROUND until known).
    function setPoint(i, elevation) {
        const o = i * 6;
        const base = elevation - BASE_BELOW_GROUND;
        const top = elevation + settings.height;
        positions[i * 6] = ground[o] + ground[o + 3] * base - origin.x;
        positions[i * 6 + 1] = ground[o + 1] + ground[o + 4] * base - origin.y;
        positions[i * 6 + 2] = ground[o + 2] + ground[o + 5] * base - origin.z;
        positions[i * 6 + 3] = ground[o] + ground[o + 3] * top - origin.x;
        positions[i * 6 + 4] = ground[o + 1] + ground[o + 4] * top - origin.y;
        positions[i * 6 + 5] = ground[o + 2] + ground[o + 5] * top - origin.z;
    }
    function placeAll() {
        for (let i = 0; i < count; i++) {
            setPoint(i, Number.isNaN(elevations[i]) ? DEFAULT_GROUND : elevations[i]);
        }
        geometry.attributes.position.needsUpdate = true;
        geometry.computeBoundingSphere();
    }
    placeAll();

    // Re-drape the points near the camera on the terrain loaded now.
    const probe = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const cameraGeo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const cameraEcef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    function drape() {
        const p = view.camera3D.position;
        cameraEcef.setFromValues(p.x, p.y, p.z).as('EPSG:4326', cameraGeo);
        let changed = false;
        for (let i = 0; i < count; i++) {
            const dLon = (lonLat[i * 2] - cameraGeo.longitude) * M_PER_DEG_LON;
            const dLat = (lonLat[i * 2 + 1] - cameraGeo.latitude) * M_PER_DEG_LAT;
            if (dLon * dLon + dLat * dLat > DRAPE_DISTANCE * DRAPE_DISTANCE) {
                continue;
            }
            probe.setFromValues(lonLat[i * 2], lonLat[i * 2 + 1], 0);
            const elevation = itowns.DEMUtils.getElevationValueAt(view.tileLayer, probe);
            if (elevation === undefined || Math.abs(elevation - elevations[i]) < 0.3) {
                continue;
            }
            elevations[i] = elevation;
            setPoint(i, elevation);
            changed = true;
        }
        if (changed) {
            geometry.attributes.position.needsUpdate = true;
            view.notifyChange();
        }
    }
    setInterval(() => {
        if (mesh.visible) {
            drape();
        }
    }, 2000);

    const folder = gui.addFolder('Neighbourhood halo (30)');
    folder.add(mesh, 'visible').name('Visible').onChange(() => view.notifyChange());
    folder.add(settings, 'height', 5, 120, 1).name('Height (m)').onChange(() => {
        placeAll();
        view.notifyChange();
    });
    folder.add(settings, 'intensity', 0, 2, 0.05).name('Intensity').onChange((value) => {
        uniforms.intensity.value = value;
        view.notifyChange();
    });
    view.notifyChange();
}
