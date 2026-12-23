import * as itowns from 'itowns';
import * as THREE from 'three';
import { SHAPES, hash } from './trees.js';
import { treesNear, treeSize } from './allTrees.js';
import { treesAt } from './buildingTrees.js';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './geoRings.js';

// Click on a building to see its 3-30-300 metrics in a side panel:
// - 3: visible trees from the Vegestrate analysis (the walls' colour), and
//   the trees that count, recomputed here (see below);
// - 30: canopy share of the neighbourhood the building stands in;
// - 300: nearest park meeting the criteria, as the crow flies, and the
//   walking zone (all parks isochrones).
//
// Which trees count for the 3 is not in the data (only a count per
// building), so it is recomputed for the selected building only: trees of
// trees_all.bin within `radius` metres of its footprint that can be seen
// from at least one point of its walls, i.e. a ray from the wall (on its
// outer side) to the middle of the crown hits no loaded building. It is an
// approximation of the Vegestrate method, shown next to the official count.
//
// Everything is built in a local east/north/up frame at the building.

const settings = {
    radius: 30,          // metres from the footprint
    showHidden: true,    // also mark the trees in range that cannot be seen
};

const WALL_STEP = 4;      // metres between wall sample points
const MAX_LEVELS = 4;     // sample heights per wall point
const RAYS_PER_TREE = 8;  // nearest wall points tried for each tree
const CLICK_TOLERANCE = 5; // pixels the mouse may move during a click
const HIGHLIGHT = '#ff2bd6';
const HIDDEN = '#ffffff';

const USAGES = {
    'Résidentiel': 'Residential',
    'Annexe': 'Annex',
    'Commercial et services': 'Commercial and services',
    'Religieux': 'Religious',
    'Sportif': 'Sports',
    'Industriel': 'Industrial',
    'Agricole': 'Agricultural',
    'Indifférencié': 'Undifferentiated',
};

const WALK_ZONES = [5, 10, 15]; // minutes, iso_cat_merged of the isochrones

// Crown geometries are shared with the tree layer: never disposed here.
const sharedGeometries = new Set(Object.values(SHAPES).map(s => s.geometry));

// --- Planar helpers (longitude/latitude in a local metric frame) ------------

const toMetres = ([lon, lat]) => [lon * M_PER_DEG_LON, lat * M_PER_DEG_LAT];

function insideRing([x, y], ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

// polygon: [outer, ...holes]
function insidePolygon(p, polygon) {
    return insideRing(p, polygon[0]) && !polygon.slice(1).some(hole => insideRing(p, hole));
}

function segmentDistance([px, py], [ax, ay], [bx, by]) {
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? THREE.MathUtils.clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function ringDistance(p, ring) {
    let d = Infinity;
    for (let i = 0; i < ring.length; i++) {
        d = Math.min(d, segmentDistance(p, ring[i], ring[(i + 1) % ring.length]));
    }
    return d;
}

function bboxOf(rings) {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    rings.forEach(ring => ring.forEach(([x, y]) => {
        box[0] = Math.min(box[0], x);
        box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x);
        box[3] = Math.max(box[3], y);
    }));
    return box;
}

// --- Reference data (30 and 300) --------------------------------------------

async function loadJson(url) {
    return (await fetch(url)).json();
}

// Polygons of a MultiPolygon in metres, with their bounding box.
function metricPolygons(feature, project = toMetres) {
    return feature.geometry.coordinates.map((polygon) => {
        const rings = polygon.map(ring => ring.map(project));
        return { rings, box: bboxOf(rings) };
    });
}

const inBox = ([x, y], box, margin = 0) => x >= box[0] - margin && x <= box[2] + margin
    && y >= box[1] - margin && y <= box[3] + margin;

function loadReferences() {
    const EARTH_RADIUS = 6378137;
    const fromMercator = ([x, y]) => toMetres([
        THREE.MathUtils.radToDeg(x / EARTH_RADIUS),
        THREE.MathUtils.radToDeg(2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2),
    ]);
    return Promise.all([
        loadJson('./layers/GeoJSON/quartiers_30.geojson'),
        loadJson('./layers/GeoJSON/parcs_300.geojson'),
        loadJson('./layers/GeoJSON/isochrones_parks_3857.geojson'),
    ]).then(([neighbourhoods, parks, isochrones]) => ({
        neighbourhoods: neighbourhoods.features.map(f => ({ properties: f.properties, polygons: metricPolygons(f) })),
        parks: parks.features.filter(f => f.properties.qualifies)
            .map(f => ({ properties: f.properties, polygons: metricPolygons(f) })),
        isochrones: isochrones.features.map(f => ({
            minutes: f.properties.iso_cat_merged,
            polygons: metricPolygons(f, fromMercator),
        })).sort((a, b) => a.minutes - b.minutes),
    }));
}

function neighbourhoodAt(p, references) {
    return references.neighbourhoods.find(n => n.polygons.some(({ rings, box }) => inBox(p, box)
        && insidePolygon(p, rings)));
}

// Nearest park meeting the criteria to the footprint: { park, distance } in
// metres (0 when the building touches or is inside the park).
function nearestPark(footprint, references) {
    let best = null;
    references.parks.forEach((park) => {
        park.polygons.forEach(({ rings, box }) => {
            footprint.forEach((p) => {
                if (best && !inBox(p, box, best.distance)) {
                    return;
                }
                const distance = insidePolygon(p, rings) ? 0 : Math.min(...rings.map(ring => ringDistance(p, ring)));
                if (!best || distance < best.distance) {
                    best = { park, distance };
                }
            });
        });
    });
    return best;
}

function walkingZone(p, references) {
    const zone = references.isochrones.find(z => z.polygons.some(({ rings, box }) => inBox(p, box)
        && insidePolygon(p, rings)));
    return zone ? zone.minutes : null;
}

// --- Panel -------------------------------------------------------------------

function element(tag, className, text) {
    const e = document.createElement(tag);
    if (className) {
        e.className = className;
    }
    if (text !== undefined) {
        e.textContent = text;
    }
    return e;
}

// Section in the style of the legend: a title with ✓ / ✗, then lines.
function ruleBlock(title, met, lines) {
    const head = element('h4', '', `${title} `);
    if (met !== null) {
        head.append(element('span', met ? 'bp-ok' : 'bp-ko', met ? '✓' : '✗'));
    }
    return [head, ...lines.map(line => (typeof line === 'string' ? element('div', 'legend-item', line) : line))];
}

// --- Module ------------------------------------------------------------------

export function addBuildingSelection(view, gui, buildingLayer) {
    let references = null;
    loadReferences().then((r) => {
        references = r;
    });

    const panel = element('div');
    panel.id = 'building-panel';
    panel.style.display = 'none';
    document.body.appendChild(panel);

    // Overlay in a local east/north/up frame at the selected building.
    const group = new THREE.Group();
    group.name = 'building selection';
    group.matrixAutoUpdate = false;
    view.scene.add(group);

    const highlightMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35, depthWrite: false });
    const edgeMaterial = new THREE.LineBasicMaterial({ color: 0xffffff });
    const crownMaterial = new THREE.MeshBasicMaterial({ color: HIGHLIGHT, transparent: true, opacity: 0.75 });
    const ringMaterial = new THREE.MeshBasicMaterial({ color: HIGHLIGHT, side: THREE.DoubleSide, depthWrite: false });
    const hiddenRingMaterial = new THREE.MeshBasicMaterial({ color: HIDDEN, side: THREE.DoubleSide, depthWrite: false });
    const sightMaterial = new THREE.LineBasicMaterial({ color: HIGHLIGHT, depthTest: false, transparent: true, opacity: 0.9 });

    const origin = new THREE.Vector3();
    const east = new THREE.Vector3();
    const north = new THREE.Vector3();
    const up = new THREE.Vector3();
    const toLocal = w => new THREE.Vector3().subVectors(w, origin).applyMatrix3(
        new THREE.Matrix3().set(east.x, east.y, east.z, north.x, north.y, north.z, up.x, up.y, up.z));
    const toWorld = l => origin.clone().addScaledVector(east, l.x).addScaledVector(north, l.y).addScaledVector(up, l.z);

    let selection = null; // { mesh, id }

    function clear() {
        group.children.slice().forEach((child) => {
            group.remove(child);
            if (child.geometry && !sharedGeometries.has(child.geometry)) {
                child.geometry.dispose();
            }
        });
        selection = null;
        panel.style.display = 'none';
        view.notifyChange();
    }

    // Building `id` of `mesh`: footprint rings (world, base and top), its
    // triangles (world) and its properties.
    function extractBuilding(mesh, id) {
        const geometry = mesh.geometry;
        const position = geometry.attributes.position;
        const batchId = geometry.attributes.batchId;
        const half = position.count / 2;
        const featureGeometry = mesh.feature?.geometries?.[id];
        mesh.updateMatrixWorld(true);
        const world = i => new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);

        const rings = [];
        if (featureGeometry) {
            featureGeometry.indices.forEach(({ offset, count }) => {
                const ring = [];
                for (let i = offset; i < offset + count; i++) {
                    ring.push({ base: world(i), top: world(i + half) });
                }
                if (ring.length > 1 && ring[0].base.distanceTo(ring[ring.length - 1].base) < 0.01) {
                    ring.pop(); // closing point
                }
                if (ring.length >= 3) {
                    rings.push(ring);
                }
            });
        }

        const triangles = [];
        const index = geometry.index;
        for (let t = 0; t < index.count; t += 3) {
            const a = index.getX(t);
            if (batchId.getX(a) === id) {
                triangles.push(world(a), world(index.getX(t + 1)), world(index.getX(t + 2)));
            }
        }
        return { rings, triangles, properties: featureGeometry?.properties || {} };
    }

    // Building meshes near `center` (world), as ray obstacles.
    function obstaclesNear(center, distance) {
        const meshes = [];
        const sphere = new THREE.Sphere();
        buildingLayer.object3d.traverse((obj) => {
            if (!obj.isMesh || !obj.geometry?.attributes.batchId) {
                return;
            }
            if (!obj.geometry.boundingSphere) {
                obj.geometry.computeBoundingSphere();
            }
            sphere.copy(obj.geometry.boundingSphere).applyMatrix4(obj.matrixWorld);
            if (sphere.center.distanceTo(center) < sphere.radius + distance) {
                meshes.push(obj);
            }
        });
        return meshes;
    }

    function select(mesh, id) {
        clear();
        const start = performance.now();
        const building = extractBuilding(mesh, id);
        if (!building.rings.length) {
            return;
        }
        selection = { mesh, id };

        // Local frame at the centre of the footprint base.
        const outer = building.rings[0];
        origin.set(0, 0, 0);
        outer.forEach(({ base }) => origin.add(base));
        origin.divideScalar(outer.length);
        up.copy(origin).normalize();
        east.set(-origin.y, origin.x, 0).normalize();
        north.crossVectors(up, east);
        group.matrix.makeBasis(east, north, up).setPosition(origin);
        group.matrixWorldNeedsUpdate = true;

        // Footprint in lon/lat and in the local frame.
        const geo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
        const ecef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
        const lonLatOf = (w) => {
            ecef.setFromValues(w.x, w.y, w.z).as('EPSG:4326', geo);
            return [geo.longitude, geo.latitude];
        };
        const footprintLonLat = building.rings.map(ring => ring.map(({ base }) => lonLatOf(base)));
        const localRings = building.rings.map(ring => ring.map(({ base, top }) => ({ base: toLocal(base), top: toLocal(top) })));
        const localFootprint = localRings.map(ring => ring.map(({ base }) => [base.x, base.y]));
        const baseZ = Math.min(...localRings[0].map(({ base }) => base.z));
        const height = Math.max(...localRings[0].map(({ base, top }) => top.z - base.z));
        const box = bboxOf(footprintLonLat);
        const center = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];

        drawBuilding(building.triangles);

        // Wall sample points, each with its outward normal.
        const samples = [];
        localRings.forEach((ring) => {
            for (let i = 0; i < ring.length; i++) {
                const a = ring[i].base;
                const b = ring[(i + 1) % ring.length].base;
                const top = Math.min(ring[i].top.z, ring[(i + 1) % ring.length].top.z);
                const length = Math.hypot(b.x - a.x, b.y - a.y);
                if (length < 0.5) {
                    continue;
                }
                const normal = new THREE.Vector3((b.y - a.y) / length, -(b.x - a.x) / length, 0);
                const mid = [(a.x + b.x) / 2 + normal.x * 0.3, (a.y + b.y) / 2 + normal.y * 0.3];
                if (insidePolygon(mid, localFootprint)) {
                    normal.negate();
                }
                const wallHeight = top - Math.max(a.z, b.z);
                const levels = Math.max(1, Math.min(MAX_LEVELS, Math.floor(wallHeight / 3)));
                const steps = Math.max(1, Math.floor(length / WALL_STEP));
                for (let s = 0; s < steps; s++) {
                    const t = (s + 0.5) / steps;
                    for (let l = 0; l < levels; l++) {
                        const z = Math.max(a.z, b.z) + 1.5 + (levels > 1 ? l * (wallHeight - 2.5) / (levels - 1) : 0);
                        samples.push({
                            point: new THREE.Vector3(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, z)
                                .addScaledVector(normal, 0.3),
                            normal,
                        });
                    }
                }
            }
        });

        // Candidate trees: within `radius` of the footprint, outside it.
        const reach = settings.radius + Math.hypot((box[2] - box[0]) * M_PER_DEG_LON, (box[3] - box[1]) * M_PER_DEG_LAT) / 2;
        const metricFootprint = footprintLonLat.map(ring => ring.map(toMetres));
        const candidates = treesNear(center[0], center[1], reach).filter((tree) => {
            const p = toMetres([tree.lon, tree.lat]);
            return !insidePolygon(p, metricFootprint)
                && Math.min(...metricFootprint.map(ring => ringDistance(p, ring))) <= settings.radius;
        });

        // Line of sight from the walls to each crown.
        const obstacles = obstaclesNear(origin, reach + 50);
        const raycaster = new THREE.Raycaster();
        const direction = new THREE.Vector3();
        // Walls must block from both sides, whatever their winding.
        const materials = new Map();
        obstacles.forEach(o => [o.material].flat().forEach(m => materials.set(m, m.side)));
        materials.forEach((side, m) => {
            m.side = THREE.DoubleSide;
        });
        let rays = 0;
        const visible = [];
        const hidden = [];
        candidates.forEach((tree) => {
            geo.setFromValues(tree.lon, tree.lat, 0);
            const elevation = itowns.DEMUtils.getElevationValueAt(view.tileLayer, geo);
            geo.as(view.referenceCrs, ecef);
            const ground = toLocal(new THREE.Vector3(ecef.x, ecef.y, ecef.z));
            ground.z = elevation === undefined ? baseZ : ground.z + elevation - 0.5;
            const size = treeSize(tree.index);
            const crownCenter = ground.clone().setZ(ground.z + size.crownBase + size.crownHeight / 2);

            const facing = samples
                .filter(({ point, normal }) => direction.subVectors(crownCenter, point).dot(normal) > 0)
                .sort((s1, s2) => s1.point.distanceToSquared(crownCenter) - s2.point.distanceToSquared(crownCenter))
                .slice(0, RAYS_PER_TREE);
            const seenFrom = facing.find(({ point }) => {
                rays++;
                const from = toWorld(point);
                const to = toWorld(crownCenter);
                const distance = from.distanceTo(to);
                raycaster.set(from, direction.subVectors(to, from).normalize());
                raycaster.far = Math.max(distance - size.radius * 0.5, 0.1);
                return raycaster.intersectObjects(obstacles, false).length === 0;
            });
            const entry = { tree, ground, size, from: seenFrom?.point, crownCenter };
            (seenFrom ? visible : hidden).push(entry);
        });

        materials.forEach((side, m) => {
            m.side = side;
        });

        drawTrees(visible, hidden);
        group.updateMatrixWorld(true);
        const ms = performance.now() - start;
        console.log(`[3-30-300] building ${id}: ${samples.length} wall points, ${candidates.length} trees in range, `
            + `${visible.length} visible, ${rays} rays on ${obstacles.length} meshes, ${ms.toFixed(0)} ms`);

        showPanel({
            properties: building.properties,
            height,
            official: treesAt(center[0], center[1]),
            center: toMetres(center),
            footprint: metricFootprint.flat(),
        });
        view.notifyChange();
    }

    function drawBuilding(triangles) {
        // Pushed slightly outwards and up, so it does not fight with the building.
        const positions = new Float32Array(triangles.length * 3);
        triangles.forEach((w, i) => {
            const l = toLocal(w);
            const outward = Math.hypot(l.x, l.y) || 1;
            positions.set([l.x + l.x / outward * 0.15, l.y + l.y / outward * 0.15, l.z + 0.1], i * 3);
        });
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        const overlay = new THREE.Mesh(geometry, highlightMaterial);
        overlay.renderOrder = 20;
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 25), edgeMaterial);
        edges.renderOrder = 21;
        group.add(overlay, edges);
    }

    function drawTrees(visible, hidden) {
        const ring = (entry, material, width) => {
            const r = entry.size.radius * 1.2;
            const mesh = new THREE.Mesh(new THREE.RingGeometry(r, r + width, 32), material);
            mesh.position.copy(entry.ground).setZ(entry.ground.z + 0.4);
            mesh.renderOrder = 20;
            return mesh;
        };
        visible.forEach((entry) => {
            const { size, ground, tree } = entry;
            const crown = new THREE.Mesh(SHAPES[size.shape].geometry, crownMaterial);
            crown.position.copy(ground).setZ(ground.z + size.crownBase);
            crown.rotation.z = hash(tree.index, 5) * Math.PI * 2;
            crown.scale.set(size.radius * 1.08, size.radius * 1.08, size.crownHeight * 1.04);
            crown.renderOrder = 20;
            const sight = new THREE.Line(new THREE.BufferGeometry().setFromPoints([entry.from, entry.crownCenter]), sightMaterial);
            sight.renderOrder = 22;
            group.add(crown, ring(entry, ringMaterial, 0.7), sight);
        });
        if (settings.showHidden) {
            hidden.forEach(entry => group.add(ring(entry, hiddenRingMaterial, 0.4)));
        }
    }

    function showPanel(info) {
        const p = info.properties;
        const close = element('button', 'bp-close', '×');
        close.title = 'Close (Esc)';
        close.addEventListener('click', clear);

        const details = [p.usage_1 ? (USAGES[p.usage_1] || p.usage_1) : 'Unknown use'];
        if (Number.isFinite(info.height)) {
            details.push(`${info.height.toFixed(1)} m`);
        }
        if (p.nombre_d_etages) {
            details.push(`${p.nombre_d_etages} floors`);
        }

        // Key of the trees drawn in the view, as legend items.
        const swatch = (className, label) => {
            const item = element('div', 'legend-item');
            item.append(element('span', `legend-swatch ${className}`), label);
            return item;
        };

        const official = info.official;
        const rule3 = ruleBlock('3 — visible trees', official < 0 ? null : official >= 3, [
            official < 0 ? 'No data' : `${official} visible tree${official === 1 ? '' : 's'}`,
            swatch('bp-tree-visible', 'Seen from the walls'),
            ...(settings.showHidden ? [swatch('bp-tree-hidden', 'In range, hidden')] : []),
        ]);

        let rule30;
        let rule300;
        if (references) {
            const neighbourhood = neighbourhoodAt(info.center, references);
            rule30 = ruleBlock('30 — neighbourhood canopy', neighbourhood ? neighbourhood.properties.pct >= 30 : null, [
                neighbourhood ? `${neighbourhood.properties.nom}: ${neighbourhood.properties.pct} %` : 'Outside the neighbourhoods']);

            const park = nearestPark(info.footprint, references);
            const zone = walkingZone(info.center, references);
            rule300 = ruleBlock('300 — park nearby', park ? park.distance <= 300 : null, [
                ...(park ? [`${park.park.properties.nom || 'Unnamed park'}: ${Math.round(park.distance)} m`] : []),
                zone ? `Walk: ≤ ${zone} min` : `Walk: > ${WALK_ZONES[WALK_ZONES.length - 1]} min`,
            ]);
        } else {
            rule30 = ruleBlock('30 — neighbourhood canopy', null, ['Loading…']);
            rule300 = ruleBlock('300 — park nearby', null, ['Loading…']);
        }

        panel.replaceChildren(close, element('h4', '', 'Selected building'),
            element('div', 'legend-item', details.join(' · ')), ...rule3, ...rule30, ...rule300);
        panel.style.display = '';
    }

    // Mouse: a click is a press and release without dragging the view.
    let down = null;
    view.domElement.addEventListener('pointerdown', (event) => {
        down = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
    }, true);
    view.domElement.addEventListener('pointerup', (event) => {
        if (!down || event.button !== 0
            || Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_TOLERANCE) {
            return;
        }
        down = null;
        const hit = view.pickObjectsAt(event, -1, buildingLayer)
            .find(h => h.face && h.object.geometry?.attributes.batchId && h.object.feature);
        if (!hit) {
            clear();
            return;
        }
        select(hit.object, hit.object.geometry.attributes.batchId.getX(hit.face.a));
    }, true);
    window.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && selection) {
            clear();
        }
    });

    const reselect = () => {
        if (selection?.mesh.parent) {
            select(selection.mesh, selection.id);
        }
    };
    const folder = gui.addFolder('Building selection (3-30-300)');
    folder.add(settings, 'radius', 5, 100, 1).name('Tree radius (m)').onFinishChange(reselect);
    folder.add(settings, 'showHidden').name('Show hidden trees').onChange(reselect);
}
