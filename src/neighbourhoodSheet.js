import * as itowns from 'itowns';
import * as THREE from 'three';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './geoRings.js';

// The "30" seen from above: every neighbourhood is filled with the colour of
// its canopy class, on a flat sheet floating above the city. Seen from high
// up, the sheet is a plain map of the neighbourhoods; as the camera comes
// down it fades out, and the buildings show without the colour of the 30.
//
// The sheet is at a constant height above the ellipsoid (`altitude`), above
// the highest roofs. Its opacity follows the camera's height above the
// ground: full above `fadeStart`, none below `fadeEnd`.
//
// Built directly from the GeoJSON polygons (no itowns layer): each polygon is
// triangulated in a local metric frame, positions are relative to a local
// origin (float32 precision).

const DEFAULT_GROUND = 170; // metres, until the terrain under the camera is loaded

const settings = {
    enabled: true,
    altitude: 450,     // metres above the ellipsoid (roofs of Part-Dieu are below 350)
    opacity: 0.85,     // opacity when fully shown
    fadeStart: 3000,   // camera height above the ground where the sheet is fully shown
    fadeEnd: 1200,     // camera height above the ground where it has vanished
};

// Read by the labels, to follow the sheet (see neighbourhoodLabels.js).
export const sheetState = {
    visibility: 0, // 0 (hidden) .. 1 (fully shown)
    altitude: settings.altitude,
};

const fillMaterial = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
});

const outlineMaterial = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
});

export async function addNeighbourhoodSheet(view, gui, colorOf, url = './layers/GeoJSON/quartiers_30.geojson') {
    const geojson = await (await fetch(url)).json();

    // Local origin: centre of the data.
    let lonMin = Infinity;
    let lonMax = -Infinity;
    let latMin = Infinity;
    let latMax = -Infinity;
    geojson.features.forEach(f => f.geometry.coordinates.forEach(polygon => polygon[0].forEach(([lon, lat]) => {
        lonMin = Math.min(lonMin, lon);
        lonMax = Math.max(lonMax, lon);
        latMin = Math.min(latMin, lat);
        latMax = Math.max(latMax, lat);
    })));
    const lon0 = (lonMin + lonMax) / 2;
    const lat0 = (latMin + latMax) / 2;
    const geo = new itowns.Coordinates('EPSG:4326', lon0, lat0, 0);
    const ecef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    geo.as(view.referenceCrs, ecef);
    const origin = new THREE.Vector3(ecef.x, ecef.y, ecef.z);

    // Per vertex: geocentric position at altitude 0 and ellipsoid normal, so
    // the sheet can be moved up and down without triangulating again.
    const fillGround = [];
    const fillColors = [];
    const fillIndices = [];
    const lineGround = [];

    function pushGround(target, lon, lat) {
        geo.setFromValues(lon, lat, 0).as(view.referenceCrs, ecef);
        const lonR = THREE.MathUtils.degToRad(lon);
        const latR = THREE.MathUtils.degToRad(lat);
        target.push(ecef.x, ecef.y, ecef.z,
            Math.cos(latR) * Math.cos(lonR), Math.cos(latR) * Math.sin(lonR), Math.sin(latR));
    }

    geojson.features.forEach((f) => {
        // Taken as linear: the renderer writes linear values as they are
        // (see shading.js), so the colour shows as written.
        const color = new THREE.Color().setStyle(colorOf(f.properties), THREE.LinearSRGBColorSpace);
        f.geometry.coordinates.forEach((polygon) => {
            // Rings without their closing point, in a local metric frame.
            const rings = polygon.filter(ring => ring.length >= 4).map(ring => ring.slice(0, -1));
            if (!rings.length) {
                return;
            }
            const toLocal = ([lon, lat]) => new THREE.Vector2((lon - lon0) * M_PER_DEG_LON, (lat - lat0) * M_PER_DEG_LAT);
            const contour = rings[0].map(toLocal);
            const holes = rings.slice(1).map(ring => ring.map(toLocal));
            const faces = THREE.ShapeUtils.triangulateShape(contour, holes);

            const start = fillGround.length / 6;
            rings.flat().forEach(([lon, lat]) => {
                pushGround(fillGround, lon, lat);
                fillColors.push(color.r, color.g, color.b);
            });
            faces.forEach(([a, b, c]) => fillIndices.push(start + a, start + b, start + c));

            // Outlines: one segment per edge.
            rings.forEach(ring => ring.forEach((p, i) => {
                const q = ring[(i + 1) % ring.length];
                pushGround(lineGround, p[0], p[1]);
                pushGround(lineGround, q[0], q[1]);
            }));
        });
    });

    const fillGeometry = new THREE.BufferGeometry();
    fillGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(fillGround.length / 2), 3));
    fillGeometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(fillColors), 3));
    fillGeometry.setIndex(fillIndices);
    const fill = new THREE.Mesh(fillGeometry, fillMaterial);
    fill.renderOrder = 5;

    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(lineGround.length / 2), 3));
    const outline = new THREE.LineSegments(lineGeometry, outlineMaterial);
    outline.renderOrder = 6;

    const group = new THREE.Group();
    group.name = 'neighbourhood sheet';
    group.add(fill, outline);
    group.position.copy(origin);
    group.visible = false;
    view.scene.add(group);

    // Vertices at `altitude` (outlines one metre above the fill).
    function placeAt(geometry, ground, altitude) {
        const positions = geometry.attributes.position.array;
        for (let i = 0, o = 0; o < ground.length; i += 3, o += 6) {
            positions[i] = ground[o] + ground[o + 3] * altitude - origin.x;
            positions[i + 1] = ground[o + 1] + ground[o + 4] * altitude - origin.y;
            positions[i + 2] = ground[o + 2] + ground[o + 5] * altitude - origin.z;
        }
        geometry.attributes.position.needsUpdate = true;
        geometry.computeBoundingSphere();
    }
    function placeAll() {
        placeAt(fillGeometry, fillGround, settings.altitude);
        placeAt(lineGeometry, lineGround, settings.altitude + 1);
        group.updateMatrixWorld(true);
        sheetState.altitude = settings.altitude;
    }
    placeAll();

    // Fade with the camera's height above the ground.
    const cameraEcef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    const cameraGeo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    view.addFrameRequester(itowns.MAIN_LOOP_EVENTS.BEFORE_RENDER, () => {
        let visibility = 0;
        if (settings.enabled) {
            const p = view.camera3D.position;
            cameraEcef.setFromValues(p.x, p.y, p.z).as('EPSG:4326', cameraGeo);
            const ground = itowns.DEMUtils.getElevationValueAt(view.tileLayer, cameraGeo) ?? DEFAULT_GROUND;
            const height = cameraGeo.altitude - ground;
            visibility = THREE.MathUtils.smoothstep(height, settings.fadeEnd, settings.fadeStart);
            // Never seen from below.
            if (cameraGeo.altitude < settings.altitude + 50) {
                visibility = 0;
            }
        }
        sheetState.visibility = visibility;
        group.visible = visibility > 0.01;
        fillMaterial.opacity = settings.opacity * visibility;
        outlineMaterial.opacity = 0.9 * visibility;
    });

    const folder = gui.addFolder('Neighbourhood sheet (30)');
    folder.add(settings, 'enabled').name('Enabled').onChange(() => view.notifyChange());
    folder.add(settings, 'altitude', 200, 1500, 10).name('Altitude (m)').onChange(() => {
        placeAll();
        view.notifyChange();
    });
    folder.add(settings, 'opacity', 0.1, 1, 0.05).name('Opacity').onChange(() => view.notifyChange());
    folder.add(settings, 'fadeStart', 500, 15000, 100).name('Fully shown above (m)').onChange(() => view.notifyChange());
    folder.add(settings, 'fadeEnd', 200, 10000, 100).name('Hidden below (m)').onChange(() => view.notifyChange());
    view.notifyChange();
}
