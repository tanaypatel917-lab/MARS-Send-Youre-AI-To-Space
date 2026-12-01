// MARS homepage af91361, geometry.ts: the first hull of wireLevels(140).
// Keep its tiny seeded line list rather than constructing a convex hull at launch.
const points = [
  -0.25522, 0.60796, -0.77689, -0.76081, -0.66983, -0.07418, -0.23527, 1.05581,
  -0.06219, 0.62449, -0.02272, -0.79004, 0.60097, 0.3884, 0.70387, 0.7957,
  -0.13011, 0.57165, -0.06874, 0.6654, 0.74759, -0.33103, 0, 0.92326, -0.36794,
  -0.47766, 0.80135, 0.50903, -0.78138, 0.40584, 0.7481, -0.3457, -0.57869,
  0.19916, -1.02632, -0.11871, -0.15352, 1.01548, 0.2669, -0.58451, -0.44969,
  0.67615, -0.53866, -0.45475, -0.70963, -0.17798, -0.28777, -0.93137, 0,
  -0.20835, -0.96115, -0.40376, -0.43143, 0.80594, -0.47572, -0.85923, 0.35477,
  0.40649, -0.54866, -0.76556, -0.63313, -0.79877, 0.14373,
];
const edges = [
  0, 1, 1, 2, 2, 0, 2, 3, 3, 0, 4, 5, 5, 3, 3, 4, 2, 4, 4, 6, 6, 7, 7, 4, 7, 5,
  8, 9, 9, 5, 5, 8, 7, 8, 10, 3, 5, 10, 9, 10, 9, 11, 11, 10, 12, 6, 4, 12, 2,
  12, 12, 7, 13, 7, 12, 13, 2, 13, 1, 13, 14, 0, 0, 15, 15, 14, 14, 11, 11, 1,
  1, 14, 16, 15, 0, 16, 3, 16, 17, 7, 13, 17, 13, 8, 8, 17, 18, 11, 9, 18, 8,
  18, 13, 18, 19, 10, 11, 19, 14, 19, 15, 19, 16, 19, 3, 19, 20, 1, 11, 20, 18,
  20, 13, 20,
];
export function wireVertices() {
  return new Float32Array(edges.flatMap((i) => points.slice(i * 3, i * 3 + 3)));
}

function hash(x: number, y: number, z: number) {
  const h = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return h - Math.floor(h);
}
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const fade = (t: number) => t * t * (3 - 2 * t);
function noise(x: number, y: number, z: number) {
  const [ix, iy, iz] = [Math.floor(x), Math.floor(y), Math.floor(z)] as const;
  const fx = fade(x - ix),
    fy = fade(y - iy);
  const layer = (k: number) =>
    mix(
      mix(hash(ix, iy, k), hash(ix + 1, iy, k), fx),
      mix(hash(ix, iy + 1, k), hash(ix + 1, iy + 1, k), fx),
      fy,
    );
  return mix(layer(iz), layer(iz + 1), fade(z - iz));
}
function fbm(x: number, y: number, z: number) {
  let result = 0,
    amplitude = 0.5;
  for (let i = 0; i < 3; i++) {
    result += amplitude * (2 * noise(x, y, z) - 1);
    x = x * 2.03 + 8.1;
    y = y * 2.03 + 4.3;
    z = z * 2.03 + 1.7;
    amplitude *= 0.5;
  }
  return result;
}

// The site's planetPoint, evaluated once on a small fixed-camera sphere.
function planetPoint(x: number, y: number, z: number) {
  const shape = (v: number) => Math.sign(v) * Math.abs(v) ** (2 / 2.3);
  const norm = Math.hypot(shape(x), shape(y), shape(z));
  x = mix(x, shape(x) / norm, 0.35);
  y = mix(y, shape(y) / norm, 0.35);
  z = mix(z, shape(z) / norm, 0.35);
  const length = Math.hypot(x, y, z);
  x /= length;
  y /= length;
  z /= length;
  const r =
    1 +
    0.045 * fbm(1.6 * x + 3.1, 1.6 * y, 1.6 * z) +
    0.012 * fbm(5 * x + 9, 5 * y, 5 * z);
  return [x * r, y * r * 1.07, z * r * 0.985];
}
export function planetSurface() {
  const vertices: number[] = [],
    indices: number[] = [];
  const rings = 24,
    slices = 48;
  for (let j = 0; j <= rings; j++) {
    const lat = Math.PI * (j / rings - 0.5);
    for (let i = 0; i <= slices; i++) {
      const lon = (2 * Math.PI * i) / slices;
      vertices.push(
        ...planetPoint(
          Math.cos(lat) * Math.sin(lon),
          Math.sin(lat),
          Math.cos(lat) * Math.cos(lon),
        ),
      );
      if (j < rings && i < slices) {
        const a = j * (slices + 1) + i,
          b = a + slices + 1;
        indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
  }
  return {
    vertices: new Float32Array(vertices),
    indices: new Uint16Array(indices),
  };
}
