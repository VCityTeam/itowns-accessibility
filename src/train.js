import * as itowns from 'itowns';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { createLitMaterial } from './shading.js';

// A small animated train arriving at Lyon Part-Dieu from the north: it runs
// along a real track (OpenStreetMap, see partdieu_train_path.geojson), brakes,
// stops at the platforms, waits, then the cycle starts again.
//
// The animation only redraws the view while the camera is near the station,
// so it costs nothing elsewhere.

const settings = {
    enabled: true,
    timeScale: 3,        // 1 = real time
    trackHeight: 0.4,    // metres above the terrain
};

const APPROACH = 1500;  // metres run before stopping
const CRUISE_SPEED = 25; // m/s (90 km/h)
const BRAKING = 400;     // metres of braking
const DWELL = 20;        // seconds stopped at the platform
const ACTIVE_DISTANCE = 8000; // metres from the station

const WIDTH = 2.9;
const HEIGHT = 4.0;
const FLOOR = 0.8;
const GAP = 0.9;
const POWER_CAR = 20;
const COACH = 18.7;
const CARS = [POWER_CAR, COACH, COACH, COACH, COACH, COACH, POWER_CAR];

// --- Geometry -----------------------------------------------------------------
// Local frame of a car: x forward (0 = rear, L = front), y left, z up from the
// rail.

const COLORS = {
    body: new THREE.Color(0xf1f2f4),
    windows: new THREE.Color(0x1f242b),
    stripe: new THREE.Color(0x2b8fd6),
    roof: new THREE.Color(0xb5bbc2),
    under: new THREE.Color(0x2b2d30),
};

function painted(geometry, color) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    const colors = new Float32Array(g.attributes.position.count * 3);
    for (let i = 0; i < colors.length; i += 3) {
        color.toArray(colors, i);
    }
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    return g;
}

function box(x0, x1, w, z0, z1, color) {
    const g = new THREE.BoxGeometry(x1 - x0, w, z1 - z0);
    g.translate((x0 + x1) / 2, 0, (z0 + z1) / 2);
    return painted(g, color);
}

function coachGeometry(length) {
    return mergeGeometries([
        box(0.3, length - 0.3, WIDTH, FLOOR, HEIGHT - 0.25, COLORS.body),
        box(0.3, length - 0.3, WIDTH * 0.86, HEIGHT - 0.25, HEIGHT, COLORS.roof),
        box(1.2, length - 1.2, WIDTH + 0.04, 2.25, 3.05, COLORS.windows),
        box(0.3, length - 0.3, WIDTH + 0.04, 1.15, 1.45, COLORS.stripe),
        box(1.5, length - 1.5, WIDTH * 0.8, 0.2, FLOOR, COLORS.under),
    ]);
}

// Power car with an aerodynamic nose at x = length.
function powerCarGeometry(length) {
    const nose = 8.5;
    const shape = new THREE.Shape();
    shape.moveTo(0.3, FLOOR);
    shape.lineTo(length - 1.2, FLOOR);
    shape.quadraticCurveTo(length, FLOOR, length, FLOOR + 0.7);
    shape.quadraticCurveTo(length - nose * 0.45, HEIGHT - 0.6, length - nose, HEIGHT);
    shape.lineTo(0.3, HEIGHT);
    shape.closePath();
    const body = new THREE.ExtrudeGeometry(shape, { depth: WIDTH, bevelEnabled: false, curveSegments: 6 });
    body.rotateX(Math.PI / 2); // shape plane XY -> XZ, extrusion along -Y
    body.translate(0, WIDTH / 2, 0);

    // Windscreen: a dark slab following the upper part of the nose.
    const screen = new THREE.Shape();
    screen.moveTo(length - nose + 0.6, HEIGHT - 0.15);
    screen.quadraticCurveTo(length - nose * 0.5, HEIGHT - 0.75, length - 2.4, FLOOR + 1.75);
    screen.lineTo(length - 3.2, FLOOR + 1.6);
    screen.lineTo(length - nose + 0.2, HEIGHT - 0.6);
    screen.closePath();
    const glass = new THREE.ExtrudeGeometry(screen, { depth: WIDTH + 0.06, bevelEnabled: false, curveSegments: 4 });
    glass.rotateX(Math.PI / 2);
    glass.translate(0, (WIDTH + 0.06) / 2, 0);

    return mergeGeometries([
        painted(body, COLORS.body),
        painted(glass, COLORS.windows),
        box(1.0, length - nose - 0.5, WIDTH + 0.04, 2.25, 3.05, COLORS.windows),
        box(0.3, length - 1.5, WIDTH + 0.04, 1.15, 1.45, COLORS.stripe),
        box(1.5, length - 2.5, WIDTH * 0.8, 0.2, FLOOR, COLORS.under),
    ]);
}

// --- Path -------------------------------------------------------------------

function buildPath(lonLats) {
    const lat0 = THREE.MathUtils.degToRad(lonLats[lonLats.length - 1][1]);
    const mx = 111320 * Math.cos(lat0); // metres per degree of longitude
    const my = 111320;
    const cumulative = [0];
    for (let i = 1; i < lonLats.length; i++) {
        const dx = (lonLats[i][0] - lonLats[i - 1][0]) * mx;
        const dy = (lonLats[i][1] - lonLats[i - 1][1]) * my;
        cumulative.push(cumulative[i - 1] + Math.hypot(dx, dy));
    }
    const length = cumulative[cumulative.length - 1];
    let hint = 0;
    // Longitude/latitude at curvilinear abscissa s (metres from the start).
    function at(s, target) {
        s = THREE.MathUtils.clamp(s, 0, length);
        if (cumulative[hint] > s) {
            hint = 0;
        }
        while (hint < cumulative.length - 2 && cumulative[hint + 1] < s) {
            hint++;
        }
        const t = (s - cumulative[hint]) / Math.max(cumulative[hint + 1] - cumulative[hint], 1e-6);
        target[0] = lonLats[hint][0] + (lonLats[hint + 1][0] - lonLats[hint][0]) * t;
        target[1] = lonLats[hint][1] + (lonLats[hint + 1][1] - lonLats[hint][1]) * t;
        return target;
    }
    return { at, length };
}

// Distance run by the head of the train since the start of the cycle.
function headDistance(t) {
    const cruise = APPROACH - BRAKING;
    const tCruise = cruise / CRUISE_SPEED;
    const deceleration = (CRUISE_SPEED * CRUISE_SPEED) / (2 * BRAKING);
    const tBrake = CRUISE_SPEED / deceleration;
    const period = tCruise + tBrake + DWELL;
    t %= period;
    if (t < tCruise) {
        return CRUISE_SPEED * t;
    }
    const tb = Math.min(t - tCruise, tBrake);
    return cruise + CRUISE_SPEED * tb - 0.5 * deceleration * tb * tb;
}

// --- Animation ----------------------------------------------------------------

export async function addTrain(view, gui) {
    const geojson = await (await fetch('./layers/GeoJSON/partdieu_train_path.geojson')).json();
    const path = buildPath(geojson.features[0].geometry.coordinates);
    const start = path.length - APPROACH; // abscissa of the head at t = 0

    const material = createLitMaterial({ vertexColors: true });
    const powerGeometry = powerCarGeometry(POWER_CAR);
    const coach = coachGeometry(COACH);
    const group = new THREE.Group();
    group.name = 'train';
    const cars = CARS.map((length, i) => {
        const mesh = new THREE.Mesh(length === POWER_CAR ? powerGeometry : coach, material);
        mesh.matrixAutoUpdate = false;
        mesh.frustumCulled = false; // moved every frame, bounds stay local
        // The last power car faces backwards.
        mesh.userData = { length, reversed: i === CARS.length - 1 };
        group.add(mesh);
        return mesh;
    });
    view.scene.add(group);

    const stationLonLat = path.at(path.length, [0, 0]);
    const station = new itowns.Coordinates('EPSG:4326', stationLonLat[0], stationLonLat[1], 170)
        .as(view.referenceCrs).toVector3();

    const lonLat = [0, 0];
    const geo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const ecef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    const front = new THREE.Vector3();
    const rear = new THREE.Vector3();
    const xAxis = new THREE.Vector3();
    const yAxis = new THREE.Vector3();
    const zAxis = new THREE.Vector3();
    let lastElevation = 170;

    function railPoint(s, target) {
        path.at(s, lonLat);
        geo.setFromValues(lonLat[0], lonLat[1], 0);
        const elevation = itowns.DEMUtils.getElevationValueAt(view.tileLayer, geo);
        if (elevation !== undefined) {
            lastElevation = elevation;
        }
        geo.altitude = lastElevation + settings.trackHeight;
        geo.as(view.referenceCrs, ecef);
        return target.set(ecef.x, ecef.y, ecef.z);
    }

    view.addFrameRequester(itowns.MAIN_LOOP_EVENTS.BEFORE_RENDER, () => {
        const active = settings.enabled
            && view.camera3D.position.distanceTo(station) < ACTIVE_DISTANCE;
        group.visible = active;
        if (!active) {
            return;
        }
        const head = start + headDistance((performance.now() / 1000) * settings.timeScale);
        let s = head;
        cars.forEach((mesh) => {
            const { length, reversed } = mesh.userData;
            railPoint(s, front);
            railPoint(s - length, rear);
            // Basis: x along the track, z the local vertical, y to the left.
            xAxis.subVectors(front, rear).normalize();
            zAxis.copy(rear).normalize();
            yAxis.crossVectors(zAxis, xAxis).normalize();
            zAxis.crossVectors(xAxis, yAxis);
            if (reversed) {
                // Nose towards the rear: rotate 180° about the vertical.
                xAxis.negate();
                yAxis.negate();
                mesh.matrix.makeBasis(xAxis, yAxis, zAxis).setPosition(front);
            } else {
                mesh.matrix.makeBasis(xAxis, yAxis, zAxis).setPosition(rear);
            }
            mesh.updateMatrixWorld(true);
            s -= length + GAP;
        });
        // Keep the animation going while the train is shown.
        view.notifyChange();
    });

    const folder = gui.addFolder('Train Part-Dieu');
    folder.add(settings, 'enabled').name('Animation').onChange(() => view.notifyChange());
    folder.add(settings, 'timeScale', 1, 10, 0.5).name('Speed ×');
    folder.add(settings, 'trackHeight', -2, 12, 0.1).name('Track height (m)');
    view.notifyChange();
}
