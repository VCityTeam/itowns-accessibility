import * as THREE from 'three';

// Helpers on GeoJSON rings ([lon, lat] arrays, closed: last point = first),
// for the Lyon area (local metric approximation).

export const M_PER_DEG_LAT = 111320;
export const M_PER_DEG_LON = 111320 * Math.cos(THREE.MathUtils.degToRad(45.76));

export function signedArea(ring) {
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    }
    return a / 2;
}

// Ring moved `distance` metres towards the inside of the polygon (outer ring:
// inside; hole: outside of the hole); a negative distance moves it outwards.
// Works in a local metric frame.
export function insetRing(ring, distance, isHole) {
    const n = ring.length - 1; // closed ring: last point = first point
    const pts = ring.slice(0, n).map(([lon, lat]) => [lon * M_PER_DEG_LON, lat * M_PER_DEG_LAT]);
    // Polygon interior on the left of the edges for a counter-clockwise ring.
    const ccw = signedArea(pts) > 0;
    const side = (ccw !== isHole) ? 1 : -1;
    const normal = (a, b) => {
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const l = Math.hypot(dx, dy) || 1;
        return [(-dy / l) * side, (dx / l) * side];
    };
    const out = pts.map((p, i) => {
        const n1 = normal(pts[(i - 1 + n) % n], p);
        const n2 = normal(p, pts[(i + 1) % n]);
        let mx = n1[0] + n2[0];
        let my = n1[1] + n2[1];
        const ml = Math.hypot(mx, my);
        if (ml < 1e-6) {
            mx = n1[0];
            my = n1[1];
        } else {
            mx /= ml;
            my /= ml;
        }
        // Miter length, capped for sharp corners.
        const k = distance / Math.max(mx * n1[0] + my * n1[1], 0.5);
        return [(p[0] + mx * k) / M_PER_DEG_LON, (p[1] + my * k) / M_PER_DEG_LAT];
    });
    out.push(out[0]);
    return out;
}
