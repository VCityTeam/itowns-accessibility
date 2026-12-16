import * as itowns from 'itowns';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { createLitMaterial } from './shading.js';

// Small animated trains passing through Lyon Part-Dieu: each comes from the
// north along a real track (OpenStreetMap, see partdieu_train_path.geojson),
// brakes, stops at the platforms, waits, then pulls away south towards
// Guillotière until it leaves the track. Several trains (TRAINS) follow each
// other on a timetable that keeps them a safe distance apart.
//
// The animation only redraws the view while the camera is near the station,
// so it costs nothing elsewhere.

const settings = {
    enabled: true,
    timeScale: 3,        // 1 = real time
    trackHeight: 0.4,    // metres above the terrain
};

const CRUISE_SPEED = 25; // m/s (90 km/h)
const BRAKING = 400;     // metres of braking
const ACCEL = 0.5;       // m/s² when leaving the station
const PAUSE = 10;        // seconds a train stays hidden between two of its runs
const SAFE_GAP = 60;     // metres kept between two trains
const ACTIVE_DISTANCE = 10000; // metres from the station

const WIDTH = 2.9;
const HEIGHT = 4.0;
const FLOOR = 0.8;
const GAP = 0.9;
const POWER_CAR = 20;
const COACH = 18.7;
const CARS = [POWER_CAR, COACH, COACH, COACH, COACH, COACH, POWER_CAR];
const TRAIN_LENGTH = CARS.reduce((sum, length) => sum + length, 0) + GAP * (CARS.length - 1);

// --- Geometry -----------------------------------------------------------------
// Local frame of a car: x forward (0 = rear, L = front), y left, z up from the
// rail.

const COLORS = {
    body: new THREE.Color(0xf1f2f4),
    windows: new THREE.Color(0x1f242b),
    roof: new THREE.Color(0xb5bbc2),
    under: new THREE.Color(0x2b2d30),
};

// The trains sharing the line. They all follow the same timetable period,
// staggered in time (see timetable()); each has its own livery stripe and
// platform dwell (seconds).
const TRAINS = [
    { stripe: 0x2b8fd6, dwell: 20 },
    { stripe: 0xd63a2b, dwell: 35 },
    { stripe: 0x2bb36a, dwell: 12 },
    { stripe: 0xf0a020, dwell: 28 },
    { stripe: 0x8a4fd6, dwell: 16 },
];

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

function coachGeometry(length, stripe) {
    return mergeGeometries([
        box(0.3, length - 0.3, WIDTH, FLOOR, HEIGHT - 0.25, COLORS.body),
        box(0.3, length - 0.3, WIDTH * 0.86, HEIGHT - 0.25, HEIGHT, COLORS.roof),
        box(1.2, length - 1.2, WIDTH + 0.04, 2.25, 3.05, COLORS.windows),
        box(0.3, length - 0.3, WIDTH + 0.04, 1.15, 1.45, stripe),
        box(1.5, length - 1.5, WIDTH * 0.8, 0.2, FLOOR, COLORS.under),
    ]);
}

// Power car with an aerodynamic nose at x = length.
function powerCarGeometry(length, stripe) {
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
        box(0.3, length - 1.5, WIDTH + 0.04, 1.15, 1.45, stripe),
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
    // Abscissa of the vertex nearest to [lon, lat].
    function abscissaOf([lon, lat]) {
        let best = 0;
        let bestDistance = Infinity;
        lonLats.forEach((p, i) => {
            const d = Math.hypot((p[0] - lon) * mx, (p[1] - lat) * my);
            if (d < bestDistance) {
                bestDistance = d;
                best = i;
            }
        });
        return cumulative[best];
    }
    return { at, length, abscissaOf };
}

// Motion of the head of a train along a path of length `length`, with a stop
// of `dwell` seconds at abscissa `stop`. Returns the run's `duration` and
// `at(t)`, the head abscissa t seconds after the start of the run (null once
// the train has left the track).
function motionProfile(stop, length, dwell) {
    const enter = TRAIN_LENGTH; // whole train on the track at t = 0
    const leave = length + TRAIN_LENGTH; // tail past the end of the track
    // Arrival: cruise, then brake to a halt at the stop.
    const cruise = Math.max(stop - BRAKING - enter, 0);
    const tCruise = cruise / CRUISE_SPEED;
    const deceleration = (CRUISE_SPEED * CRUISE_SPEED) / (2 * BRAKING);
    const tBrake = CRUISE_SPEED / deceleration;
    const tArrive = tCruise + tBrake + dwell;
    // Departure: accelerate up to cruise speed, then keep it.
    const tAccel = CRUISE_SPEED / ACCEL;
    const dAccel = 0.5 * ACCEL * tAccel * tAccel;
    const dDepart = leave - stop;
    const tDepart = dDepart <= dAccel
        ? Math.sqrt((2 * dDepart) / ACCEL)
        : tAccel + (dDepart - dAccel) / CRUISE_SPEED;
    const duration = tArrive + tDepart;

    function at(t) {
        if (t < 0 || t >= duration) {
            return null;
        }
        if (t < tCruise) {
            return enter + CRUISE_SPEED * t;
        }
        if (t < tArrive) {
            const tb = Math.min(t - tCruise, tBrake);
            return enter + cruise + CRUISE_SPEED * tb - 0.5 * deceleration * tb * tb;
        }
        const td = t - tArrive;
        if (td < tAccel) {
            return stop + 0.5 * ACCEL * td * td;
        }
        return stop + dAccel + CRUISE_SPEED * (td - tAccel);
    }
    return { duration, at };
}

// Smallest delay (seconds) after which `follower` can start its run behind
// `leader` without ever coming closer than SAFE_GAP to the leader's tail.
function minimalHeadway(leader, follower) {
    for (let lag = 0; ; lag += 1) {
        let safe = true;
        for (let t = lag; t < leader.duration && safe; t += 0.5) {
            const front = leader.at(t);
            const back = follower.at(t - lag);
            safe = front === null || back === null || front - TRAIN_LENGTH - back >= SAFE_GAP;
        }
        if (safe) {
            return lag;
        }
    }
}

// Timetable: every train repeats its run with the same period. Each train
// starts as soon as it is safe behind the previous one (a longer dwell
// delays the next train), and the period is long enough for the last train
// to be followed safely by the first one again, and for each train to leave
// the track (plus PAUSE) before its next run. Returns, for each train, a
// function of the global time t giving its head abscissa, or null when it is
// off the track.
function timetable(stop, length) {
    const runs = TRAINS.map(({ dwell }) => motionProfile(stop, length, dwell));
    const lags = runs.map((run, i) => minimalHeadway(run, runs[(i + 1) % runs.length]));
    const total = lags.reduce((sum, lag) => sum + lag, 0);
    const period = Math.max(total, Math.max(...runs.map(run => run.duration)) + PAUSE);
    const slack = (period - total) / runs.length; // spread evenly
    let offset = 0;
    return runs.map((run, i) => {
        const start = offset;
        offset += lags[i] + slack;
        return t => run.at((((t - start) % period) + period) % period);
    });
}

// --- Animation ----------------------------------------------------------------

export async function addTrain(view, gui) {
    const geojson = await (await fetch('./layers/GeoJSON/partdieu_train_path.geojson')).json();
    const feature = geojson.features[0];
    const path = buildPath(feature.geometry.coordinates);
    const stop = path.abscissaOf(feature.properties.stop);
    const schedule = timetable(stop, path.length);

    const material = createLitMaterial({ vertexColors: true });
    const trains = TRAINS.map(({ stripe }, t) => {
        const color = new THREE.Color(stripe);
        const powerGeometry = powerCarGeometry(POWER_CAR, color);
        const coach = coachGeometry(COACH, color);
        const group = new THREE.Group();
        group.name = `train-${t + 1}`;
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
        return { group, cars, headAt: schedule[t] };
    });

    const stationLonLat = path.at(stop, [0, 0]);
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

    function placeTrain(cars, head) {
        let s = head;
        cars.forEach((mesh) => {
            const { length, reversed } = mesh.userData;
            // A car beyond either end of the track is hidden (the track
            // positions are clamped, so it would pile up on the last point).
            mesh.visible = s - length >= 0 && s <= path.length;
            if (!mesh.visible) {
                s -= length + GAP;
                return;
            }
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
    }

    view.addFrameRequester(itowns.MAIN_LOOP_EVENTS.BEFORE_RENDER, () => {
        const active = settings.enabled
            && view.camera3D.position.distanceTo(station) < ACTIVE_DISTANCE;
        const time = (performance.now() / 1000) * settings.timeScale;
        trains.forEach(({ group, cars, headAt }) => {
            const head = active ? headAt(time) : null;
            group.visible = head !== null;
            if (head !== null) {
                placeTrain(cars, head);
            }
        });
        if (active) {
            // Keep the animation going near the station.
            view.notifyChange();
        }
    });

    const folder = gui.addFolder('Train Part-Dieu');
    folder.add(settings, 'enabled').name('Animation').onChange(() => view.notifyChange());
    folder.add(settings, 'timeScale', 1, 10, 0.5).name('Speed ×');
    folder.add(settings, 'trackHeight', -2, 12, 0.1).name('Track height (m)');
    view.notifyChange();
}
