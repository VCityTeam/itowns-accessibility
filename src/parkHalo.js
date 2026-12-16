import * as itowns from 'itowns';
import * as THREE from 'three';

// Vertical light curtain along park boundaries: bright at the foot, fading
// upwards, blended additively so it reads as a glow.
//
// The park polygons are extruded by itowns (FeatureGeometryLayer), which
// drapes their base on the terrain. Extruded meshes store the base vertices
// in the first half of the position buffer and the top vertices in the
// second half: we keep only the side faces and tag each vertex with
// aGlow = 0 (base) / 1 (top) for the gradient.
//
// itowns attaches a FileSource's meshes to the single tile containing the
// data's centre and hides them whenever that tile leaves the camera frustum,
// which would hide every halo at once. So the curtains are built once, then
// moved into a group of their own in the scene.
//
// The base altitude itowns computes is read from whatever terrain is loaded
// when the layer is built, often coarse, so curtains could end up buried or
// floating. They are re-draped every couple of seconds on the terrain loaded
// at that time (a few thousand elevation reads).

const BASE_BELOW_GROUND = 3; // metres, hides small terrain mismatches

const settings = {
    height: 35,       // metres
    intensity: 1.1,
    color: '#7dffb0',
};

const uniforms = {
    haloColor: { value: new THREE.Color().setStyle(settings.color, THREE.LinearSRGBColorSpace) },
    intensity: { value: settings.intensity },
};

const haloMaterial = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */`
        #include <common>
        #include <logdepthbuf_pars_vertex>
        attribute float aGlow;
        varying float vGlow;
        void main() {
            vGlow = aGlow;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            #include <logdepthbuf_vertex>
        }`,
    fragmentShader: /* glsl */`
        #include <common>
        #include <logdepthbuf_pars_fragment>
        uniform vec3 haloColor;
        uniform float intensity;
        varying float vGlow;
        void main() {
            #include <logdepthbuf_fragment>
            // Bright line at the foot, long soft tail upwards.
            float glow = pow(1.0 - vGlow, 1.6) * 0.6 + pow(1.0 - vGlow, 20.0) * 1.4;
            gl_FragColor = vec4(haloColor * glow * intensity, 1.0);
        }`,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
});

const haloGroup = new THREE.Group();
haloGroup.name = 'park halo';
let built = false;
const curtains = []; // per mesh: base vertices position on the ellipsoid, normal and lon/lat

function toCurtain(mesh) {
    const geometry = mesh.geometry;
    const count = geometry.attributes.position.count;
    const half = count / 2;

    const glow = new Float32Array(count);
    glow.fill(1, half);
    geometry.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1));

    // Keep side faces only: triangles mixing base and top vertices (the
    // roof made by itowns only uses top vertices).
    const index = geometry.index.array;
    const sides = [];
    for (let i = 0; i < index.length; i += 3) {
        const a = index[i] < half;
        const b = index[i + 1] < half;
        const c = index[i + 2] < half;
        if (!(a === b && b === c)) {
            sides.push(index[i], index[i + 1], index[i + 2]);
        }
    }
    geometry.setIndex(sides);
    geometry.deleteAttribute('color');
    mesh.material = haloMaterial;
    mesh.renderOrder = 10; // after opaque and other transparent objects
    mesh.frustumCulled = true;
    geometry.computeBoundingSphere();

    // Detach from the itowns tile, keeping the world placement.
    mesh.updateMatrixWorld(true);
    const world = mesh.matrixWorld.clone();
    mesh.removeFromParent();
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(world);
    haloGroup.add(mesh);
    mesh.updateMatrixWorld(true);

    // For re-draping: geocentric point at altitude 0 and ellipsoid normal of
    // each base vertex, plus its longitude/latitude.
    const position = geometry.attributes.position;
    const ground = new Float64Array(half * 6);
    const lonLat = new Float64Array(half * 2);
    const p = new THREE.Vector3();
    const geo = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
    const ecef = new itowns.Coordinates('EPSG:4978', 0, 0, 0);
    for (let i = 0; i < half; i++) {
        p.fromBufferAttribute(position, i).applyMatrix4(world);
        ecef.setFromValues(p.x, p.y, p.z).as('EPSG:4326', geo);
        lonLat[i * 2] = geo.longitude;
        lonLat[i * 2 + 1] = geo.latitude;
        geo.altitude = 0;
        geo.as('EPSG:4978', ecef);
        const lon = THREE.MathUtils.degToRad(geo.longitude);
        const lat = THREE.MathUtils.degToRad(geo.latitude);
        ground.set([ecef.x, ecef.y, ecef.z,
            Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)], i * 6);
    }
    curtains.push({ mesh, half, ground, lonLat, inverse: world.clone().invert() });
}

// Re-drape every curtain on the terrain currently loaded.
const probe = new itowns.Coordinates('EPSG:4326', 0, 0, 0);
const v = new THREE.Vector3();
function drape(view) {
    let changed = false;
    curtains.forEach(({ mesh, half, ground, lonLat, inverse }) => {
        const position = mesh.geometry.attributes.position;
        for (let i = 0; i < half; i++) {
            probe.setFromValues(lonLat[i * 2], lonLat[i * 2 + 1], 0);
            const elevation = itowns.DEMUtils.getElevationValueAt(view.tileLayer, probe);
            if (elevation === undefined) {
                continue;
            }
            const o = i * 6;
            const base = elevation - BASE_BELOW_GROUND;
            v.set(ground[o] + ground[o + 3] * base, ground[o + 1] + ground[o + 4] * base, ground[o + 2] + ground[o + 5] * base)
                .applyMatrix4(inverse);
            if (Math.abs(v.z - position.getZ(i)) > 0.5 || Math.abs(v.x - position.getX(i)) > 0.5) {
                changed = true;
            }
            position.setXYZ(i, v.x, v.y, v.z);
            const top = base + BASE_BELOW_GROUND + settings.height;
            v.set(ground[o] + ground[o + 3] * top, ground[o + 1] + ground[o + 4] * top, ground[o + 2] + ground[o + 5] * top)
                .applyMatrix4(inverse);
            position.setXYZ(i + half, v.x, v.y, v.z);
        }
        if (changed) {
            position.needsUpdate = true;
        }
    });
    if (changed) {
        view.notifyChange();
    }
}

export function createParkHaloLayer(source, baseAltitude, view) {
    view.scene.add(haloGroup);
    setInterval(() => {
        if (haloGroup.visible && curtains.length) {
            drape(view);
        }
    }, 2000);

    const layer = new itowns.FeatureGeometryLayer('park halo', {
        source,
        // A FileSource is loaded on the single tile of this level that
        // contains the data's centre, keeping only the features whose first
        // point lies in that tile: level 7 (~1.4°) covers the whole
        // metropolis. Altitudes are fixed afterwards by drape().
        zoom: { min: 7 },
        onMeshCreated: (featureMesh) => {
            const meshes = [];
            featureMesh.traverse((obj) => {
                if (obj.isMesh) {
                    meshes.push(obj);
                }
            });
            if (built) {
                // The tile was reloaded: the curtains already exist.
                meshes.forEach(m => m.geometry.dispose());
                return;
            }
            built = meshes.length > 0;
            meshes.forEach(toCurtain);
            view.notifyChange();
        },
        style: {
            fill: {
                base_altitude: baseAltitude,
                extrusion_height: () => settings.height,
            },
        },
    });

    layer.addGUI = (gui) => {
        const folder = gui.addFolder('Park halo');
        folder.add(haloGroup, 'visible').name('Visible').onChange(() => view.notifyChange());
        folder.add(settings, 'intensity', 0, 2, 0.05).name('Intensity').onChange((v) => {
            uniforms.intensity.value = v;
            view.notifyChange();
        });
        folder.addColor(settings, 'color').name('Colour').onChange((v) => {
            uniforms.haloColor.value.setStyle(v, THREE.LinearSRGBColorSpace);
            view.notifyChange();
        });
    };
    return layer;
}
