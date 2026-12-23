import * as itowns from 'itowns';
import * as THREE from 'three';
import { sheetState } from './neighbourhoodSheet.js';

// Name and canopy share of each neighbourhood (the "30"), as HTML labels
// placed over the view.
//
// itowns' own label layer (ColorLayer addLabelLayer) throws in
// Label2DRenderer.render ("reading 'labels'") when tiles are replaced quickly,
// for a label source that does not cover the whole globe, and that stops the
// render loop. With about 300 labels, projecting them ourselves every frame
// is cheap and lets us show only the nearby ones.
//
// While the neighbourhood sheet is shown (see neighbourhoodSheet.js), labels
// sit on it and are shown from much farther, so the whole map can be read.

const settings = {
    visible: true,
    maxDistance: 3500, // metres from the camera
    sheetMaxDistance: 25000, // metres from the camera, while the sheet is shown
};

export async function addNeighbourhoodLabels(view, gui, url = './layers/GeoJSON/quartiers_30_labels.geojson') {
    const geojson = await (await fetch(url)).json();

    const container = document.createElement('div');
    container.className = 'neighbourhood-labels';
    view.domElement.appendChild(container);

    const geo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const ecef = new itowns.Coordinates(view.referenceCrs, 0, 0, 0);
    const labels = geojson.features.map((f) => {
        const [lon, lat] = f.geometry.coordinates;
        const element = document.createElement('div');
        element.className = 'neighbourhood-label';
        const name = document.createElement('strong');
        name.textContent = f.properties.nom;
        const pct = document.createElement('span');
        pct.textContent = `${f.properties.pct} % canopée`;
        element.append(name, pct);
        element.style.display = 'none';
        container.appendChild(element);
        return {
            lon, lat, element, elevation: 170, placed: false, width: 0, height: 0,
            ground: new THREE.Vector3(), up: new THREE.Vector3(), position: new THREE.Vector3(),
        };
    });

    // Geocentric point at altitude 0 and local vertical of each label.
    labels.forEach((label) => {
        geo.setFromValues(label.lon, label.lat, 0).as(view.referenceCrs, ecef);
        label.ground.set(ecef.x, ecef.y, ecef.z);
        const lonR = THREE.MathUtils.degToRad(label.lon);
        const latR = THREE.MathUtils.degToRad(label.lat);
        label.up.set(Math.cos(latR) * Math.cos(lonR), Math.cos(latR) * Math.sin(lonR), Math.sin(latR));
    });

    // Elevation of the terrain (known as tiles load).
    function place(label) {
        geo.setFromValues(label.lon, label.lat, 0);
        const elevation = itowns.DEMUtils.getElevationValueAt(view.tileLayer, geo);
        if (elevation !== undefined) {
            label.elevation = elevation;
            label.placed = true;
        }
    }

    const projected = new THREE.Vector3();
    const boxes = [];
    view.addFrameRequester(itowns.MAIN_LOOP_EVENTS.AFTER_RENDER, () => {
        container.style.display = settings.visible ? '' : 'none';
        if (!settings.visible) {
            return;
        }
        const camera = view.camera3D;
        const width = view.domElement.clientWidth;
        const height = view.domElement.clientHeight;

        // On the sheet while it is shown, 25 m above the ground otherwise.
        const onSheet = sheetState.visibility > 0.5;
        const maxDistance = onSheet ? Math.max(settings.maxDistance, settings.sheetMaxDistance) : settings.maxDistance;

        // Nearest first, so that they win when labels overlap.
        const candidates = [];
        labels.forEach((label) => {
            if (!label.placed) {
                place(label);
            }
            const altitude = onSheet ? sheetState.altitude + 5 : label.elevation + 25;
            label.position.copy(label.up).multiplyScalar(altitude).add(label.ground);
            const distance = camera.position.distanceTo(label.position);
            if (distance > maxDistance) {
                label.element.style.display = 'none';
                return;
            }
            projected.copy(label.position).project(camera);
            if (projected.z > 1 || Math.abs(projected.x) > 1.1 || Math.abs(projected.y) > 1.1) {
                label.element.style.display = 'none';
                return;
            }
            candidates.push({
                label,
                distance,
                x: (projected.x + 1) / 2 * width,
                y: (1 - projected.y) / 2 * height,
            });
        });
        candidates.sort((a, b) => a.distance - b.distance);

        boxes.length = 0;
        candidates.forEach(({ label, distance, x, y }) => {
            if (!label.width) {
                label.element.style.display = '';
                label.width = label.element.offsetWidth;
                label.height = label.element.offsetHeight;
            }
            const box = [x - label.width / 2, y - label.height / 2, x + label.width / 2, y + label.height / 2];
            const overlaps = boxes.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
            if (overlaps) {
                label.element.style.display = 'none';
                return;
            }
            boxes.push(box);
            label.element.style.display = '';
            label.element.style.transform = `translate(${box[0].toFixed(1)}px, ${box[1].toFixed(1)}px)`;
            // Fade out towards the distance limit.
            label.element.style.opacity = Math.min(1, (maxDistance - distance) / (maxDistance * 0.25)).toFixed(2);
        });
    });

    const folder = gui.addFolder('Neighbourhood labels (30)');
    folder.add(settings, 'visible').name('Show').onChange(() => view.notifyChange());
    folder.add(settings, 'maxDistance', 500, 15000, 250).name('Max distance (m)').onChange(() => view.notifyChange());
    folder.add(settings, 'sheetMaxDistance', 500, 30000, 500).name('Max distance, sheet (m)').onChange(() => view.notifyChange());
    view.notifyChange();
}
