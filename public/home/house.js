// The 3D house on the home maintenance page. The outside is modelled on photos of the real house;
// the rooms inside are a stand-in layout until there are photos of them.
// createHouse(canvas, { onPick, onMove }) returns { focus(area), open(yes), floor(id), light(states), project(area) }.
// To change the house, edit the parts between "Yard" and "Movement". Units are roughly metres:
// the front door faces +z, the first floor is y = 0 and the lawn is y = -0.45.
window.createHouse = (canvas, { onPick, onMove }) => {
  const T = window.THREE;
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false; // redrawn only while something moves
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.localClippingEnabled = true;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.3;
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(28, 1, 1, 200);

  scene.add(new T.HemisphereLight('#eef0f2', '#45423e', 1.25));
  const moon = new T.DirectionalLight('#fff0df', 2.1);
  moon.position.set(-9, 15, 13);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  Object.assign(moon.shadow.camera, { left: -17, right: 17, top: 17, bottom: -14, near: 1, far: 50 });
  moon.shadow.bias = -0.0006;
  moon.shadow.normalBias = 0.03;
  scene.add(moon);

  // ---- Surfaces: patterns drawn once and repeated by the metre ----
  function pattern(size, metres, draw) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, size, size);
    draw(g, size);
    const t = new T.CanvasTexture(c);
    t.wrapS = t.wrapT = T.RepeatWrapping;
    t.repeat.set(1 / metres, 1 / metres);
    t.colorSpace = T.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }
  const shade = (a) => `rgba(20,24,30,${a})`;
  const PATTERNS = {
    shakes: pattern(512, 1.6, (g, s) => { // wide painted shingles
      for (let row = 0; row < 5; row++) {
        const y = (row * s) / 5;
        for (let i = 0; i < 9; i++) { g.fillStyle = shade(0.02 + ((i * 7 + row * 5) % 5) * 0.018); g.fillRect((i * s) / 9, y, s / 9, s / 5); }
        g.fillStyle = shade(0.5); g.fillRect(0, y + s / 5 - 6, s, 6);
        g.fillStyle = shade(0.3); for (let i = 0; i < 3; i++) g.fillRect(((i + (row % 2) / 2 + 0.2) * s) / 3, y, 3, s / 5);
      }
    }),
    roof: pattern(512, 1.8, (g, s) => {
      for (let row = 0; row < 12; row++) for (let i = 0; i < 10; i++) {
        g.fillStyle = shade([0.02, 0.22, 0.1, 0.34, 0.16, 0.05, 0.28][(i * 3 + row * 5 + ((i * row) % 4)) % 7]);
        g.fillRect((((i + (row % 2) / 2) % 10) * s) / 10, (row * s) / 12, s / 10, s / 12);
        g.fillStyle = shade(0.35); g.fillRect(0, (row * s) / 12, s, 2);
      }
    }),
    lap: pattern(256, 0.6, (g, s) => { for (let i = 0; i < 4; i++) { g.fillStyle = shade(0.42); g.fillRect(0, (i * s) / 4, s, 5); g.fillStyle = shade(0.12); g.fillRect(0, (i * s) / 4 + 5, s, 8); } }),
    boards: pattern(256, 0.9, (g, s) => { for (let i = 0; i < 6; i++) { g.fillStyle = shade((i % 3) * 0.07); g.fillRect((i * s) / 6, 0, s / 6, s); g.fillStyle = shade(0.45); g.fillRect((i * s) / 6, 0, 4, s); } }),
    grass: pattern(512, 5, (g, s) => { for (let i = 0; i < 2600; i++) { g.fillStyle = i % 3 ? shade(0.13) : 'rgba(255,240,170,.22)'; g.fillRect((i * 197.3) % s, (i * 71.7 + ((i * i) % 31)) % s, 3, 7); } }),
    speckle: pattern(256, 1.2, (g, s) => { for (let i = 0; i < 900; i++) { g.fillStyle = shade(0.05 + (i % 4) * 0.05); g.fillRect((i * 89.3) % s, (i * 47.9 + ((i * i) % 23)) % s, 3, 3); } }),
  };
  // Lays a pattern on by position, so it has the same scale on every piece
  function lay(geo) {
    const p = geo.attributes.position, n = geo.attributes.normal, uv = geo.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i)), az = Math.abs(n.getZ(i));
      uv.setXY(i, ax > ay && ax > az ? p.getZ(i) : p.getX(i), ay >= ax && ay >= az ? p.getZ(i) : p.getY(i));
    }
  }

  // Everything above this height is cut away, to look down into one floor
  const cut = new T.Plane(new T.Vector3(0, -1, 0), 100);
  // Where each floor is cut, the height to look at, and its rooms from left to right with the wall between them
  const FLOORS = {
    up: { cut: 4, y: 2.6, rooms: ['bedrooms', 'bathroom'], split: 1 },
    main: { cut: 2.05, y: 0.1, rooms: ['living', 'kitchen'], split: 0.4 },
    base: { cut: -0.62, y: -2.2, rooms: ['basement'], split: 9 },
  };

  // ---- Building blocks ----
  // Each area keeps its own materials, so its lights can go on and off separately.
  // Pieces go into the fixed house, or into a part that moves away when the house opens.
  const areas = {};
  const parts = {};
  for (const id of ['fixed', 'lid', 'lawn', 'door', 'up', 'main', 'base']) scene.add((parts[id] = new T.Group()));
  let here = null, into = parts.fixed;
  function area(id, center, size, lamp) {
    here = areas[id] ??= { id, mats: {}, on: 0, want: 0 };
    if (center) Object.assign(here, { center: new T.Vector3(...center), size });
    if (lamp) {
      here.lamp = new T.PointLight('#ffc27a', 0, lamp[3] || 4.6, 1.6);
      here.lamp.position.set(lamp[0], lamp[1], lamp[2]);
      scene.add(here.lamp);
    }
  }
  // A colour, or "colour pattern" such as "#9d9184 shakes"
  function mat(look, glow = 0) {
    const [color, map] = look.split(' ');
    return (here.mats[look + glow] ??= Object.assign(
      new T.MeshStandardMaterial({ color, map: PATTERNS[map] || null, roughness: 0.88, emissive: color, emissiveIntensity: 0,
        side: T.DoubleSide, shadowSide: T.BackSide, clippingPlanes: [cut], clipShadows: true }), { userData: { glow, map } }));
  }
  function put(geo, look, x, y, z, glow) {
    const m = new T.Mesh(geo, mat(look, glow));
    if (m.material.map) lay(geo);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    m.userData.area = here.id;
    into.add(m);
    return m;
  }
  // x, y, z is the middle of the bottom face, so things stand on floors
  const box = (color, x, y, z, w, h, d, glow) => put(new T.BoxGeometry(w, h, d), color, x, y + h / 2, z, glow);
  const tube = (color, x, y, z, r, h, r2 = r, glow) => put(new T.CylinderGeometry(r2, r, h, 20), color, x, y + h / 2, z, glow);
  const ball = (color, x, y, z, r, glow) => put(new T.IcosahedronGeometry(r, 1), color, x, y, z, glow);
  const blob = (color, x, y, z, w, h, d) => { const m = put(new T.SphereGeometry(0.5, 20, 14), color, x, y, z); m.scale.set(w, h, d); return m; };
  // A flat outline pushed back by some depth; side = true stands it across the house, with points as [z, y]
  function slab(look, points, depth, x, y, z, side) {
    const g = new T.ExtrudeGeometry(new T.Shape(points.map(([a, b]) => new T.Vector2(side ? -a : a, b))), { depth, bevelEnabled: false });
    if (side) g.rotateY(Math.PI / 2);
    return put(g, look, x, y, z);
  }
  // A sloped sheet that follows a line from [z1, y1] to [z2, y2]
  function slope(look, x, w, [z1, y1], [z2, y2], thick) {
    const len = Math.hypot(z2 - z1, y2 - y1);
    const m = put(new T.BoxGeometry(w, thick, len), look, x, (y1 + y2) / 2, (z1 + z2) / 2);
    m.rotation.x = -Math.asin((y2 - y1) / len) * Math.sign(z2 - z1 || 1);
    return m;
  }
  // A sash window with six panes over one. out: 1 faces the street, -1 faces the back yard
  function sash(x, y, z, w, h, out = 1, frame = '#ddd3c4') {
    box(frame, x, y - 0.13, z, w + 0.3, h + 0.26, 0.09);
    box('#f4f1ea', x, y - 0.03, z + out * 0.03, w + 0.06, h + 0.06, 0.07);
    box('#51707c', x, y, z + out * 0.05, w, h, 0.06, 1.25).material = mat('#ffc56e', 1.25);
    const f = z + out * 0.09;
    box('#f4f1ea', x, y + h / 2 - 0.025, f, w, 0.05, 0.03);
    for (const k of [-1, 1]) box('#f4f1ea', x + (k * w) / 6, y + h / 2, f, 0.025, h / 2, 0.02);
    box('#f4f1ea', x, y + h * 0.75, f, w, 0.025, 0.02);
  }
  // A room seen from the front: floor, back wall and a window or not
  function shell(x1, x2, y, h, wall, floor, windows = []) {
    const w = x2 - x1, x = (x1 + x2) / 2;
    box(floor, x, y, 0.62, w, 0.08, 5.3);
    box(wall, x, y, -1.96, w, h, 0.08);
    for (const wx of windows) {
      box('#f4ead8', wx, y + 0.95, -1.9, 1.02, 1.02, 0.08);
      box('#17394a', wx, y + 1.02, -1.86, 0.88, 0.88, 0.06);
      box('#f4ead8', wx, y + 1.02, -1.83, 0.05, 0.88, 0.05);
      box('#f4ead8', wx, y + 1.44, -1.83, 0.88, 0.05, 0.05);
    }
  }

  // ---- Yard ----
  const G = -0.45; // lawn level
  const shakes = '#aca397 shakes', lap = '#aea599 lap', trim = '#cfc4b4', roofing = '#6a747e roof', concrete = '#b9b0a0 speckle', mulch = '#3a2c28 speckle', stain = '#7c4036 boards';
  area('yard', [0.2, 0, -7.5], 9);
  function ground(x1, x2, z1, z2) {
    const x = (x1 + x2) / 2, z = (z1 + z2) / 2, w = x2 - x1, d = z2 - z1;
    box('#77854f grass', x, G - 0.2, z, w, 0.2, d);
    box('#6b4a3a speckle', x, -1.45, z, w, 0.8, d);
    box('#543a30 speckle', x, -2.8, z, w, 1.35, d);
  }
  ground(-10, -4.4, -14, 3.4);
  ground(4.4, 6.6, -14, 3.4);
  ground(-4.4, 4.4, -14, -2.1);
  box('#543a30 speckle', 0, -2.8, 0.65, 8.8, 0.42, 5.5);
  box(concrete, -6.9, G, -1.3, 3, 0.03, 9.4); // driveway
  box(concrete, -4.5, G, -7.4, 0.9, 0.03, 3.4); // path beside the garage

  // Back fence and right fence in weathered wood, vinyl on the driveway side
  box('#93877a boards', -1.7, G, -13.92, 16.6, 1.75, 0.08);
  box('#93877a boards', 6.52, G, -8.6, 0.08, 1.75, 10.7);
  for (let i = 0; i < 7; i++) box('#7d7267', -9.8 + i * 2.7, G, -13.84, 0.12, 1.8, 0.1);
  box('#cbbfaa boards', -9.92, G, -6, 0.06, 1.75, 15.8);
  for (let i = 0; i < 8; i++) box('#f3f1ea', -9.9, G, 1.8 - i * 2.24, 0.16, 1.95, 0.16);
  box('#f3f1ea', -9.9, G + 1.68, -6, 0.1, 0.12, 15.8);

  // Planting beds edged with stones
  box(mulch, 0.3, G, -13.2, 11.6, 0.04, 1.4);
  box(mulch, 5.8, G, -8.8, 1.4, 0.04, 8);
  const stones = ['#a9a59c', '#8c8f93', '#b89f8c', '#77808a'];
  const stone = (x, z, i) => { const m = ball(stones[i % 4], x, G + 0.08, z, 0.17 + (i % 3) * 0.03); m.scale.y = 0.75; m.rotation.y = i; };
  for (let i = 0; i < 25; i++) stone(-4.6 + i * 0.4, -12.45 + Math.sin(i) * 0.05, i);
  for (let i = 0; i < 18; i++) stone(5.05 + Math.sin(i * 2) * 0.05, -12 + i * 0.42, i + 2);
  const cone = (color, x, y, z, r, h) => { const m = put(new T.ConeGeometry(r, h, 14), color, x, y + h / 2, z); return m; };
  blob('#4f8a4a', 5.5, 1.5, -10.4, 1.2, 4.2, 1.2); // arborvitae
  blob('#5a9652', 5.6, 1.1, -8.7, 1.05, 3.4, 1.05);
  tube('#6b5145', 5.4, G, -13, 0.16, 1); // blue spruce
  for (let i = 0; i < 5; i++) cone(i % 2 ? '#5b8a8c' : '#507c80', 5.4, G + 0.7 + i * 1.15, -13, 1.6 - i * 0.28, 1.9);
  for (let i = 0; i < 6; i++) ball('#c98f58', -1.6 + i * 0.75, G + 0.4 + (i % 2) * 0.1, -13.3, 0.24); // dried hydrangeas
  tube('#d8d2c4', -3.6, G, -13, 0.07, 0.6, 0.1); // bird bath
  tube('#d8d2c4', -3.6, G + 0.6, -13, 0.2, 0.09, 0.32);
  // The big oak behind the garage
  tube('#5f4d45', -8.4, G, -13.1, 0.4, 4.6, 0.24);
  for (const [dx, dz, tilt, turn] of [[0.9, 0, -0.7, 0], [-0.7, 0.2, 0.6, 0], [0.1, 0.7, 0, 0.7]]) { const b = tube('#5f4d45', -8.4 + dx, 3.6, -13.1 + dz, 0.15, 2.6, 0.07); b.rotation.set(turn, 0, tilt); }
  for (const [x, y, z, q, c] of [[-8.4, 6.9, -13.1, 1.7, 0], [-6.7, 6.1, -12.9, 1.35, 1], [-9.7, 5.9, -12.6, 1.25, 2], [-7.9, 5.7, -11.7, 1.2, 1], [-7.3, 7.6, -13.4, 1.15, 2]]) ball(['#c8763a', '#b8632f', '#d08c46'][c], x, y, z, q);
  // Fire pit
  box(mulch, -6.4, G, -13, 6, 0.03, 1.5);
  for (let i = 0; i < 12; i++) for (const k of [0, 1]) { const a = ((i + k / 2) / 12) * Math.PI * 2; const b = box(k ? '#a5785f' : '#8f6853', -5.3 + Math.cos(a) * 0.5, G + k * 0.17, -13 + Math.sin(a) * 0.5, 0.17, 0.16, 0.25); b.rotation.y = -a; }
  tube('#ff9a45', -5.3, G + 0.08, -13, 0.38, 0.14, 0.38, 1.5);

  // Deck off the back, with a clipped corner and stairs down to the lawn
  slab(stain, [[-3.9, 2.1], [4.2, 2.1], [4.2, 5.4], [-0.6, 5.4], [-1.6, 4.4], [-3.9, 4.4]], 0.14, 0, -0.2, 0).rotation.x = -Math.PI / 2;
  const rail = (x1, z1, x2, z2) => {
    const len = Math.hypot(x2 - x1, z2 - z1), turn = -Math.atan2(z2 - z1, x2 - x1), n = Math.round(len / 0.24);
    for (const [y, t] of [[0.78, 0.09], [0.08, 0.05]]) { const b = box('#7c4036', (x1 + x2) / 2, y - 0.06, (z1 + z2) / 2, len + 0.08, t, 0.12); b.rotation.y = turn; }
    for (let i = 0; i <= n; i++) box('#8a4a3e', x1 + ((x2 - x1) * i) / n, i % 6 ? 0 : G, z1 + ((z2 - z1) * i) / n, i % 6 ? 0.05 : 0.11, i % 6 ? 0.75 : 1.2, i % 6 ? 0.05 : 0.11);
  };
  rail(-3.9, -4.35, -2.9, -4.35);
  rail(-1.6, -4.35, -0.6, -5.35);
  rail(-0.6, -5.35, 4.15, -5.35);
  rail(4.15, -5.35, 4.15, -2.2);
  rail(-3.85, -4.35, -3.85, -2.2);
  box(stain, -2.25, G, -4.65, 1.2, 0.18, 0.5);
  tube('#2b3a42', 2.4, -0.06, -4, 0.05, 0.62); // table and chairs
  tube('#51606a', 2.4, 0.56, -4, 0.7, 0.05);
  for (const s of [-1, 1]) { box('#a8a193', 2.4 + s * 1.05, 0.25, -4, 0.5, 0.06, 0.5); box('#a8a193', 2.4 + s * 1.3, 0.28, -4, 0.06, 0.55, 0.5); }
  for (const x of [-3.2, 0.2, 0.75]) { tube('#40484c', x, -0.06, -4, 0.16, 0.28, 0.21); ball('#87935a', x, 0.36, -4, 0.24); }

  // Front yard: drops away with its slab when the house opens, to show the basement
  into = parts.lawn;
  ground(-10, 6.6, 3.4, 9);
  box(concrete, -6.9, G, 6.2, 3, 0.03, 5.6);
  box(concrete, 0, G, 7.1, 1.05, 0.05, 3.8);
  for (const z of [6.4, 7.6, 8.7]) box('#8d8578', 0, G + 0.045, z, 1.05, 0.01, 0.04);
  for (const s of [-1, 1]) {
    box(mulch, s * 0.98, G, 7.1, 0.85, 0.04, 3.8);
    box(mulch, s * 2.75, G, 3.95, 3.5, 0.05, 1.1);
    const hedge = box('#6b8748', s * 1.15, G, 5.35, 0.85, 0.75, 0.8); hedge.rotation.y = 0.05;
    for (let i = 0; i < 5; i++) for (let k = 0; k < 6; k++) { // clumps of tall grass
      const g = cone(k % 2 ? '#8fa055' : '#768c48', s * 1.02 + Math.cos(k) * 0.12, G, 6.15 + i * 0.6 + Math.sin(k) * 0.12, 0.07, 0.42 + (k % 3) * 0.06);
      g.rotation.set(Math.sin(k) * 0.55, 0, -Math.cos(k) * 0.55);
    }
    for (let i = 0; i < 8; i++) stone(s * (1.6 + i * 0.4), 4.6, i);
  }
  tube('#5b3a38', 2.9, G, 4, 0.05, 0.4); // Japanese maple
  for (const [x, y, q] of [[2.9, 0.15, 0.4], [2.55, 0.02, 0.3], [3.25, 0, 0.32]]) ball('#8c3a3f', x, y, 4, q).scale.y = 0.65;
  for (let i = 0; i < 40; i++) { const l = box(['#c8763a', '#b8632f', '#d6a052'][i % 3], i % 2 ? 1.7 + ((i * 2.37) % 4.6) : -5.2 + ((i * 1.83) % 3.6), G + 0.01, 5 + ((i * 1.31) % 3.8), 0.13, 0.015, 0.1); l.rotation.y = i; }
  for (let i = 0; i < 3; i++) box(concrete, 0, G, 3.65 + i * 0.32, 1.75, 0.42 - i * 0.14, 0.5); // steps
  for (const s of [-1, 1]) { // black railings
    for (let i = 0; i < 6; i++) box('#20282d', s * 0.82, G + 0.1, 3.5 + i * 0.19, 0.03, 1.15 - (i > 1 ? (i - 1) * 0.13 : 0), 0.03);
    const top = box('#20282d', s * 0.82, 0.62, 4, 0.04, 0.04, 1.05); top.rotation.x = 0.42;
  }
  // The dog, sitting on the front walk
  const D = 7.3, ink = '#1b1a1e';
  blob(ink, 0.1, G + 0.36, D - 0.08, 0.42, 0.66, 0.5).rotation.x = -0.35;
  blob(ink, 0.1, G + 0.18, D - 0.22, 0.56, 0.32, 0.46);
  blob('#f3efe8', 0.1, G + 0.45, D + 0.13, 0.22, 0.36, 0.16);
  tube('#2f8fc4', 0.1, G + 0.64, D + 0.03, 0.15, 0.06);
  blob(ink, 0.1, G + 0.84, D + 0.08, 0.34, 0.32, 0.34);
  blob(ink, 0.1, G + 0.77, D + 0.25, 0.2, 0.17, 0.24);
  blob('#e8828c', 0.1, G + 0.69, D + 0.31, 0.09, 0.05, 0.13);
  for (const s of [-1, 1]) {
    tube(ink, 0.1 + s * 0.12, G + 0.05, D + 0.15, 0.055, 0.4);
    blob('#f3efe8', 0.1 + s * 0.12, G + 0.08, D + 0.19, 0.13, 0.08, 0.17);
    cone(ink, 0.1 + s * 0.13, G + 0.93, D + 0.04, 0.07, 0.14).rotation.z = -s * 0.6;
    blob('#c98d45', 0.1 + s * 0.075, G + 0.87, D + 0.235, 0.04, 0.04, 0.03);
  }
  into = parts.fixed;

  // Car on the driveway
  const cz = 0.6;
  box('#23272d', -6.9, G + 0.28, cz, 1.75, 0.5, 4.1);
  slab('#15262f', [[-1.5, 0], [1.25, 0], [0.45, 0.52], [-0.9, 0.55]], 1.5, -7.65, G + 0.78, cz, true);
  for (const s of [-1, 1]) {
    for (const z of [-1.3, 1.3]) { const t = tube('#121416', -6.9 + s * 0.82, G + 0.15, cz + z, 0.34, 0.2); t.rotation.z = Math.PI / 2; t.position.y = G + 0.34; }
    box('#fff1c9', -6.9 + s * 0.6, G + 0.52, cz + 2.06, 0.4, 0.1, 0.03, 0.9);
    box('#d8463c', -6.9 + s * 0.6, G + 0.56, cz - 2.06, 0.4, 0.1, 0.03, 0.9);
  }

  // ---- Garage: at the end of the driveway, gable to the street ----
  area('garage', [-7, 1, -6], 4.4, [-7, 1.7, -7.6, 6]);
  const gx = -7, gable = [[-1.95, 0], [1.95, 0], [1.95, 2.35], [0, 3.9], [-1.95, 2.35]];
  slab(lap, gable, 0.1, gx, G, -12);
  for (const s of [-1, 1]) box(lap, gx + s * 1.9, G, -9, 0.1, 2.35, 5.9);
  box('#8b8478', gx, G, -9, 3.8, 0.06, 5.9);
  for (const s of [-1, 1]) { const q = box(roofing, gx + s * 1.09, 2.63, -9, 2.8, 0.12, 6.5); q.rotation.z = -s * 0.672; }
  const side = (z, y, w, h, look, glow) => box(look, gx + 1.97, G + y, z, 0.07, h, w, glow);
  side(-6.9, 0.05, 1, 2.1, '#e6dfd3'); side(-6.9, 0.05, 0.84, 1.98, '#f1eee6');
  for (const z of [-8.7, -10.6]) { side(z, 0.75, 1, 1.4, '#ddd3c4'); box('#ffc56e', gx + 1.99, G + 0.87, z, 0.07, 1.16, 0.76, 1.25); box('#f4f1ea', gx + 2.02, G + 1.43, z, 0.05, 0.05, 0.76); }
  for (let i = 0; i < 5; i++) box('#3c3230', gx + 2.35, G, -12.2 + i * 0.16, 0.03, 1.9, 0.03); // trellis
  for (const y of [0.6, 1.2, 1.85]) box('#3c3230', gx + 2.35, G + y, -11.88, 0.03, 0.03, 0.68);
  box('#a9744a', gx - 1.4, 0.45, -8.6, 0.7, 0.08, 3); // workbench
  for (const z of [-7.3, -9.9]) box('#8d6148', gx - 1.4, G + 0.06, z, 0.6, 0.84, 0.1);
  box('#d1503a', gx - 1.45, 0.53, -8, 0.36, 0.25, 0.6);
  for (const [y, z, c] of [[1.35, -8.2, '#2f7f86'], [1.35, -8.8, '#f0c25b'], [1.35, -9.5, '#d1503a']]) box(c, gx - 1.62, y, z, 0.3, 0.3, 0.4);
  box('#8d6148', gx - 1.62, 1.28, -8.8, 0.42, 0.06, 2.4);
  box('#e2644b', gx + 0.9, G + 0.35, -7.8, 0.6, 0.3, 0.85); // lawn mower
  for (const [x, z] of [[0.6, -7.5], [1.2, -7.5], [0.6, -8.15], [1.2, -8.15]]) { const t = tube('#20282d', gx + x, G + 0.12, z, 0.15, 0.08); t.rotation.z = Math.PI / 2; }
  { const h = box('#20282d', gx + 0.9, G + 0.6, -8.55, 0.5, 0.05, 1); h.rotation.x = 0.75; }
  for (const z of [-10.2, -11.1]) { const t = put(new T.TorusGeometry(0.33, 0.035, 8, 24), '#20282d', gx + 0.9, G + 0.42, z); t.rotation.y = Math.PI / 2; } // bike
  box('#2f8fc4', gx + 0.9, G + 0.6, -10.65, 0.05, 0.05, 0.9);
  into = parts.door; // its front, which lifts when you look inside
  slab(lap, gable, 0.08, gx, G, -6.02);
  box('#e6dfd3', gx, G, -5.95, 2.75, 2.3, 0.08);
  box('#cdbcae', gx, G, -5.91, 2.5, 2.15, 0.08);
  for (let row = 0; row < 4; row++) for (let i = 0; i < 4; i++) {
    if (row === 2) { box('#ffc56e', gx - 0.93 + i * 0.62, G + 0.1 + row * 0.53, -5.86, 0.48, 0.36, 0.04, 1.25); box('#f4f1ea', gx - 0.93 + i * 0.62, G + 0.265 + row * 0.53, -5.83, 0.48, 0.03, 0.03); box('#f4f1ea', gx - 0.93 + i * 0.62, G + 0.1 + row * 0.53, -5.83, 0.03, 0.36, 0.03); }
    else box('#c2b0a2', gx - 0.93 + i * 0.62, G + 0.09 + row * 0.53, -5.86, 0.48, 0.37, 0.03);
  }
  for (const s of [-1, 1]) { const q = box(trim, gx + s * 1.07, 2.6, -5.8, 2.72, 0.2, 0.08); q.rotation.z = -s * 0.672; }
  into = parts.fixed;

  // ---- Rooms (a stand-in layout) ----
  area('basement', [0, -1.1, 0], 5.6, [0.4, -0.7, 0.9, 6]);
  shell(-4.3, 4.3, -2.35, 2.35, '#8fa3a3', '#6f7f80');
  for (const x of [-3.2, -2.1]) { // washer and dryer
    box('#f1f1ec', x, -2.27, -1.2, 0.95, 1, 0.9);
    put(new T.TorusGeometry(0.28, 0.06, 10, 28), '#5c7480', x, -1.8, -0.74);
    put(new T.CircleGeometry(0.26, 28), '#1f3f4d', x, -1.8, -0.735);
  }
  tube('#e8e4d8', 0.6, -2.27, -1.1, 0.42, 1.6); // water heater
  tube('#c9793f', 0.45, -0.67, -1.1, 0.05, 0.75);
  tube('#4a90b8', 0.78, -0.67, -1.1, 0.05, 0.75);
  box('#5b8296', 2.1, -2.27, -1.1, 1, 1.45, 1); // furnace
  box('#e07b4f', 2.1, -1.35, -0.58, 0.5, 0.2, 0.05, 0.6);
  box('#b9c4c4', 2.1, -0.82, -1.1, 0.5, 0.4, 0.5);
  box('#b9c4c4', 0.9, -0.5, -1.35, 5.8, 0.34, 0.4);
  box('#a9744a', 3.45, -2.27, 0, 0.75, 0.9, 2); // workbench
  box('#d1503a', 3.45, -1.37, 0.3, 0.4, 0.26, 0.6);
  for (let i = 1; i < 8; i++) box('#c9a26e', -2.2 + i * 0.27, -2.27 + (i - 1) * 0.3, 0.8, 0.29, 0.08, 1); // stairs

  area('living', [-1.85, 1.2, 0], 4.1, [-1.7, 1.75, 0.8]);
  shell(-4.3, 0.35, 0, 2.4, '#d98f63', '#a8744c', [-2.9]);
  box('#d6cba9', -1.7, 0.08, 0.5, 2.8, 0.03, 1.9);
  box('#2f7f86', -2.35, 0.18, -0.9, 2, 0.36, 0.85); // sofa
  box('#2f7f86', -2.35, 0.5, -1.25, 2, 0.5, 0.24);
  for (const x of [-3.4, -1.3]) box('#286d74', x, 0.18, -0.9, 0.22, 0.58, 0.9);
  box('#f0c25b', -2.95, 0.54, -0.98, 0.42, 0.36, 0.16).rotation.z = 0.2;
  box('#7a5140', -2.2, 0.3, 0.55, 1.1, 0.08, 0.6);
  for (const x of [-2.65, -1.75]) box('#7a5140', x, 0.08, 0.55, 0.07, 0.24, 0.5);
  box('#a65a49', -0.45, 0.08, -1.55, 1.2, 2.2, 0.65); // fireplace
  box('#2a2324', -0.45, 0.08, -1.2, 0.7, 0.7, 0.04);
  box('#ff9a45', -0.45, 0.1, -1.17, 0.42, 0.3, 0.04, 2.2);
  box('#6d4636', -0.45, 1.05, -1.2, 1.35, 0.1, 0.25);
  tube('#37474d', -3.65, 0.08, 0.6, 0.04, 1.3);
  tube('#ffe3ad', -3.65, 1.3, 0.6, 0.26, 0.34, 0.16, 1.6);

  area('kitchen', [2.25, 1.2, 0], 3.6, [2.1, 1.85, 0.9]);
  shell(0.45, 4.3, 0, 2.4, '#7fb7a8', '#d8cdb8', [2.35]);
  box('#dfe4e2', 0.98, 0.08, -1.45, 0.86, 1.9, 0.85); // refrigerator
  box('#9aa7a8', 0.98, 1.3, -1.01, 0.8, 0.03, 0.03);
  box('#7f8c8e', 1.28, 0.8, -1, 0.05, 0.4, 0.05);
  box('#2f5f6b', 2.05, 0.08, -1.5, 1.2, 0.82, 0.75); // counters
  box('#2f5f6b', 3.72, 0.08, -1.5, 0.52, 0.82, 0.75);
  box('#f3eee2', 2.05, 0.9, -1.48, 1.22, 0.07, 0.82);
  box('#f3eee2', 3.72, 0.9, -1.48, 0.54, 0.07, 0.82);
  tube('#c4cccc', 2.3, 0.97, -1.65, 0.03, 0.34);
  box('#c4cccc', 2.3, 1.29, -1.55, 0.05, 0.05, 0.26);
  box('#e3e6e4', 3.05, 0.08, -1.48, 0.8, 0.88, 0.8); // oven
  box('#20292c', 3.05, 0.2, -1.07, 0.6, 0.42, 0.03);
  box('#ff8b3d', 3.05, 0.26, -1.05, 0.46, 0.16, 0.02, 1.6);
  for (const [x, z] of [[2.87, -1.65], [3.23, -1.65], [2.87, -1.3], [3.23, -1.3]]) tube('#20292c', x, 0.96, z, 0.12, 0.02);
  box('#c4cccc', 3.05, 1.65, -1.6, 0.8, 0.22, 0.6);
  box('#c4cccc', 3.05, 1.87, -1.7, 0.36, 0.5, 0.36);
  box('#c98d55', 2.3, 0.88, 0.6, 1.5, 0.08, 0.8); // island
  box('#f3eee2', 2.3, 0.08, 0.6, 1.25, 0.8, 0.6);
  for (const x of [1.95, 2.65]) { tube('#37474d', x, 1.95, 0.6, 0.012, 0.45); tube('#ffe3ad', x, 1.78, 0.6, 0.15, 0.18, 0.06, 1.8); }

  area('bedrooms', [-1.55, 3.6, 0], 4.4, [-1.6, 4.2, 0.8]);
  shell(-4.3, 0.95, 2.48, 2.32, '#6f9ec0', '#b98a5e', [-3.1, 0]);
  box('#7a5140', -1.55, 2.56, -1.75, 1.75, 1.15, 0.12); // bed
  box('#7a5140', -1.55, 2.6, -0.7, 1.65, 0.25, 2.1);
  box('#f6f0e2', -1.55, 2.85, -0.7, 1.6, 0.22, 2.05);
  box('#e2644b', -1.55, 2.93, -0.35, 1.68, 0.19, 1.4);
  for (const x of [-1.95, -1.15]) box('#fffaf0', x, 3.07, -1.4, 0.6, 0.15, 0.36);
  for (const x of [-2.75, -0.35]) { box('#8d6148', x, 2.56, -1.55, 0.48, 0.5, 0.45); tube('#ffe3ad', x, 3.12, -1.55, 0.15, 0.24, 0.09, 1.8); }
  box('#d9b27c', -3.62, 2.56, 0.3, 0.55, 1, 1.4); // dresser
  for (const y of [2.72, 3.04]) box('#8d6148', -3.33, y, 0.3, 0.03, 0.05, 0.7);

  area('bathroom', [2.55, 3.6, 0], 3.2, [2.5, 4.2, 0.8]);
  shell(1.05, 4.3, 2.48, 2.32, '#e6b8a2', '#cfe0dd', [2.9]);
  box('#fbfaf5', 2.95, 2.62, -1.25, 1.75, 0.6, 0.95); // tub
  box('#8fd3dc', 2.95, 3.19, -1.25, 1.5, 0.05, 0.7);
  tube('#c4cccc', 3.75, 3.2, -1.55, 0.03, 0.4);
  tube('#fbfaf5', 1.6, 2.56, -0.95, 0.2, 0.42, 0.25); // toilet
  box('#fbfaf5', 1.6, 2.8, -1.4, 0.55, 0.62, 0.28);
  box('#2f5f6b', 3.65, 2.56, 0.5, 0.6, 0.75, 1); // vanity
  box('#fbfaf5', 3.63, 3.31, 0.5, 0.66, 0.08, 1.06);
  box('#bfe0e6', 3.93, 3.55, 0.5, 0.03, 0.8, 0.8, 0.5);
  box('#f0c25b', 2.3, 2.56, 0.7, 1, 0.03, 0.65);

  // ---- Outside of the house ----
  const eave = 2.75, ridge = [0.5, 6.3];
  area('house', [0, 7.9, 0.5], 0);
  // Sides: steep in front, a full second floor behind
  const profile = [[3.4, 0], [3.4, eave], [ridge[0], ridge[1] - 0.05], [-2.1, 5.4], [-2.1, 0]];
  for (const s of [-1, 1]) {
    slab(shakes, profile, 0.12, s * 4.4 - 0.06, 0, 0, true);
    box('#9a8f82', s * 4.4, G, 0.65, 0.14, 0.47, 5.5);
    box('#7f8c8e', s * 4.4, -2.38, 0.65, 0.14, 1.95, 5.5);
  }
  box(lap, 0, 0, -2.08, 8.8, 5.4, 0.1);
  box('#9a8f82', 0, G, -2.08, 8.8, 0.47, 0.12);
  box(trim, 0.4, 0, 0.62, 0.12, 2.4, 5.2);
  slab(trim, [[3.1, 2.48], [2.35, 3.6], [1.5, 4.7], [-2, 4.7], [-2, 2.48]], 0.12, 0.94, 0, 0, true);
  for (const s of [-1, 1]) slab('#efe3cf', [[3.3, 0], [3.3, 2.6], [1.6, 4.7], [-2, 4.7], [-2, 0]], 0.03, s * 4.325 - 0.015, 0, 0, true); // plaster
  box('#d9cbb2', 0, 2.38, 0.62, 8.68, 0.11, 5.4);
  box('#d9cbb2', 0, -0.08, 0.62, 8.68, 0.09, 5.4);
  // Glass on the back belongs to the room behind it, so it lights up with that room
  for (const [id, x] of [['bedrooms', -3], ['bedrooms', -0.6], ['bathroom', 2.6]]) { area(id); sash(x, 3.45, -2.15, 0.8, 1.25, -1); }
  area('kitchen');
  box('#f4f1ea', 1.6, -0.02, -2.15, 2.5, 2.15, 0.08); // sliding door to the deck
  for (const x of [1, 2.2]) box('#ffc56e', x, 0.08, -2.18, 1.08, 1.95, 0.08, 1.25);
  area('living');
  sash(-2.4, 0.75, -2.15, 0.95, 1.3, -1);
  const flank = (id, s, y, z) => { area(id); box('#ddd3c4', s * 4.48, y - 0.12, z, 0.06, 1.5, 1.1); box('#ffc56e', s * 4.5, y, z, 0.06, 1.26, 0.8, 1.25); box('#f4f1ea', s * 4.52, y + 0.6, z, 0.05, 0.05, 0.8); };
  flank('living', -1, 0.85, 1.9); flank('living', -1, 0.85, -0.6); flank('bedrooms', -1, 3.2, 0.4);
  flank('kitchen', 1, 0.85, 1.9); flank('kitchen', 1, 0.85, -0.6); flank('bathroom', 1, 3.2, 0.4);

  // Front wall, front roof and dormers lift off together
  into = parts.lid;
  area('basement');
  box('#a99c8d speckle', 0, G, 3.38, 8.8, 0.45, 0.12);
  for (const x of [-3.2, 3.2]) box('#ffc56e', x, G + 0.13, 3.43, 0.7, 0.24, 0.05, 1.25);
  area('house');
  box(shakes, 0, 0, 3.36, 8.8, eave, 0.12);
  for (const s of [-1, 1]) box(trim, s * 4.22, G + 0.1, 3.5, 0.13, eave + 0.3, 0.1); // downspouts
  area('living');
  sash(-2.6, 0.72, 3.45, 0.86, 1.42);
  area('kitchen');
  sash(2.5, 0.72, 3.45, 0.86, 1.42);
  area('house'); // front door in its stepped surround
  box('#a09385', 0, -0.03, 3.44, 1.44, 2.42, 0.12);
  box('#b3a798', 0, -0.03, 3.48, 1.2, 2.28, 0.12);
  box('#cfc4b4', 0, -0.03, 3.52, 0.96, 2.14, 0.1);
  box('#ffc56e', 0, 0.12, 3.55, 0.66, 1.86, 0.07, 1.1);
  for (const x of [-0.11, 0.11]) box('#f4f1ea', x, 0.12, 3.6, 0.025, 1.86, 0.02);
  for (let i = 1; i < 5; i++) box('#f4f1ea', 0, 0.12 + i * 0.372, 3.6, 0.66, 0.025, 0.02);
  box('#c9a85a', -0.4, 0.95, 3.6, 0.04, 0.14, 0.05);
  box('#f7f5ef', -1.02, 1.42, 3.5, 0.17, 0.32, 0.17); // lantern
  box('#ffb45a', -1.02, 1.48, 3.52, 0.12, 0.19, 0.17, 2.4);
  cone('#f7f5ef', -1.02, 1.74, 3.5, 0.14, 0.12);
  box('#474b50', -0.98, 0.72, 3.5, 0.27, 0.28, 0.13); // mailbox
  area('roof', [0, 4.6, 1.4], 6.6);
  slope(roofing, 0, 9.1, [3.62, eave - 0.18], ridge, 0.13);
  box('#e3dacb', 0, eave - 0.24, 3.68, 9.1, 0.15, 0.15); // gutter
  for (const s of [-1, 1]) {
    const x = s * 2.5;
    area(s < 0 ? 'bedrooms' : 'bathroom');
    slab(lap, [[-0.68, 0], [0.68, 0], [0.68, 1.5], [0, 2.1], [-0.68, 1.5]], 0.1, x, 3.32, 2.7);
    for (const k of [-1, 1]) slab(lap, [[2.8, 3.32], [2.8, 4.84], [1.7, 4.84]], 0.08, x + k * 0.64 - 0.04, 0, 0, true);
    sash(x, 3.62, 2.82, 0.68, 1.12);
    area('roof');
    for (const k of [-1, 1]) {
      const q = box(roofing, x + k * 0.39, 5.08, 1.85, 1.06, 0.09, 2.2); q.rotation.z = -k * 0.723;
      const f = box(trim, x + k * 0.38, 5.0, 2.9, 1.02, 0.13, 0.07); f.rotation.z = -k * 0.723;
    }
    box(trim, x, 3.3, 2.82, 1.45, 0.07, 0.1);
  }
  into = parts.fixed;
  slope(roofing, 0, 9.1, ridge, [-2.4, 5.36], 0.13);
  box('#e3dacb', 0, 5.2, -2.42, 9.1, 0.15, 0.13);
  box('#a59886 speckle', -0.7, 5.6, -0.3, 0.85, 1.25, 0.6); // chimney with its metal cap
  box('#b7aa98', -0.7, 6.85, -0.3, 0.98, 0.1, 0.72);
  tube('#c8cdcf', -0.7, 6.95, -0.3, 0.14, 0.22);
  tube('#dfe3e4', -0.7, 7.2, -0.3, 0.23, 0.06);

  // The tops of the cut walls, one set per floor, like the dark walls of a floor plan
  for (const [id, f] of Object.entries(FLOORS)) {
    into = parts[id];
    const front = id === 'up' ? 2.42 : 3.36; // upstairs is cut where the front roof slopes in
    const cap = (x1, z1, x2, z2) => box('#1c2a31', (x1 + x2) / 2, f.cut - 0.042, (z1 + z2) / 2, x2 - x1 + 0.2, 0.04, z2 - z1 + 0.2);
    cap(-4.4, -2.04, 4.4, -2.04);
    cap(-4.4, -2.04, -4.4, front);
    cap(4.4, -2.04, 4.4, front);
    if (f.split < 4) cap(f.split, -2.04, f.split, front);
    if (id !== 'up') cap(-4.4, front, 4.4, front);
    else {
      for (const [a, b] of [[-4.4, -3.14], [-1.86, 1.86], [3.14, 4.4]]) cap(a, front, b, front);
      for (const x of [-2.5, 2.5]) { cap(x - 0.64, 2.76, x + 0.64, 2.76); for (const k of [-1, 1]) cap(x + k * 0.64, front, x + k * 0.64, 2.76); }
    }
  }
  into = parts.fixed;

  // ---- Movement ----
  // Chimney smoke
  const puffs = [0, 1, 2, 3, 4].map((i) => {
    const m = new T.Mesh(new T.IcosahedronGeometry(0.3, 1), new T.MeshStandardMaterial({ color: '#dce9ec', transparent: true, depthWrite: false }));
    m.userData.t = i / 5;
    scene.add(m);
    return m;
  });
  // Stars, on a wide shell behind everything
  const stars = new Float32Array(900);
  for (let i = 0; i < 300; i++) {
    const a = Math.random() * Math.PI * 2, h = Math.random();
    stars.set([Math.cos(a) * 80, h * 60 - 8, Math.sin(a) * 80], i * 3);
  }
  scene.add(new T.Points(new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(stars, 3)), new T.PointsMaterial({ color: '#d7ecf2', size: 1.7, sizeAttenuation: false, transparent: true, opacity: 0.75 })));

  // ---- Camera ----
  const calm = matchMedia('(prefers-reduced-motion:reduce)').matches;
  const now = { x: -1, y: 3, z: 0, r: 46, yaw: -1.3, pitch: 0.6, open: 0, door: 0, cut: 9 };
  const goal = { ...now };
  const INSIDE = ['living', 'kitchen', 'bedrooms', 'bathroom', 'basement'];
  let focused = '', opened = false, level = null, w = 1, h = 1, zoom = 1, clock = 0;
  function aim() {
    const a = areas[focused];
    const half = Math.tan((camera.fov * Math.PI) / 360);
    const [x, y, z, across, tall, back] = a ? [a.center.x, a.center.y, a.center.z, a.size + 0.8, a.size * 0.8 + 0.8, INSIDE.includes(focused) ? 3.6 : 0]
      : level ? [0, level.y, 0.66, 10, 7.4, 0] : opened ? [0, 1.8, 1, 10.4, 9.6, 2] : [-1.6, 1.9, 0, 15.6, 11.5, 3]; // what has to fit
    goal.cut = level ? level.cut : 9;
    if (level && a) { // one room of a floor, still from above
      const { split, rooms } = level;
      const [x1, x2] = rooms.length === 1 ? [-4.4, 4.4] : focused === rooms[0] ? [-4.4, split] : [split, 4.4];
      Object.assign(goal, { x: (x1 + x2) / 2, y: level.y, z: 0.66, r: Math.max((x2 - x1 + 0.9) / (2 * half * (w / h)), 6.6 / (2 * half)) * zoom, open: 0, door: 0 });
      return;
    }
    Object.assign(goal, { x, y, z, r: Math.max(across / (2 * half * (w / h)), tall / (2 * half)) * zoom + back });
    goal.open = level ? 0 : opened || INSIDE.includes(focused) ? 1 : 0;
    goal.door = focused === 'garage' ? 1 : 0;
  }
  // [yaw, pitch] to look from
  const VIEWS = { '': [-0.5, 0.2], garage: [0.12, 0.2], yard: [3.1, 0.62], roof: [-0.35, 0.5] };
  function look([yaw, pitch]) {
    const turn = Math.PI * 2;
    now.yaw -= Math.round((now.yaw - yaw) / turn) * turn; // the short way round
    goal.yaw = yaw;
    goal.pitch = pitch;
    aim();
    if (calm) Object.assign(now, goal);
  }
  function focus(id) {
    focused = id;
    zoom = 1;
    if (!id || !INSIDE.includes(id)) opened = false;
    if (level) return look(ABOVE);
    look(VIEWS[id] || [0.12, 0.17]);
  }
  const ABOVE = [0, 1.5];
  // Looks down on one floor: 'up', 'main' or 'base', or '' for the whole house again
  function floor(id) {
    level = FLOORS[id] || null;
    opened = false;
    focused = '';
    zoom = 1;
    look(level ? ABOVE : VIEWS['']);
  }
  function open(yes) {
    level = null;
    opened = yes;
    look(yes ? [0.1, 0.12] : VIEWS['']);
  }
  function resize() {
    w = canvas.clientWidth || 1;
    h = canvas.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    aim();
  }
  const sizer = new ResizeObserver(resize);
  sizer.observe(canvas);
  resize();
  focus('');

  // Drag to turn, pinch or ctrl+wheel to zoom, tap to pick. Up and down swipes still scroll the page on a phone.
  const fingers = new Map();
  let moved = 0, spread = 0;
  const gap = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const setZoom = (z) => { zoom = Math.min(1.5, Math.max(0.45, z)); aim(); };
  canvas.addEventListener('pointerdown', (e) => {
    if (!fingers.size) moved = 0;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    canvas.setPointerCapture(e.pointerId);
    if (fingers.size === 2) { spread = gap(); moved = 99; }
  });
  canvas.addEventListener('pointermove', (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    const dx = e.clientX - f.x, dy = e.clientY - f.y;
    f.x = e.clientX; f.y = e.clientY;
    if (fingers.size === 2) { const g = gap(); if (g > 0) setZoom(zoom * (spread / g)); spread = g; return; }
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved < 6) return;
    goal.yaw -= dx * 0.006;
    if (goal.open) goal.yaw = Math.min(0.9, Math.max(-0.9, goal.yaw)); // inside is only built to be seen from the front
    goal.pitch = Math.min(level ? 1.5 : 1.1, Math.max(level ? 0.7 : 0.03, goal.pitch + dy * 0.005));
  });
  const ray = new T.Raycaster();
  canvas.addEventListener('pointerup', (e) => {
    fingers.delete(e.pointerId);
    if (moved >= 6) return;
    const b = canvas.getBoundingClientRect();
    ray.setFromCamera(new T.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, 1 - ((e.clientY - b.top) / b.height) * 2), camera);
    const hit = ray.intersectObjects(Object.values(parts).filter((p) => p.visible), true).find((x) => x.point.y < cut.constant);
    onPick(hit ? roomAt(hit) : '');
  });
  // The walls belong to the whole house, so a tap on them picks the room behind
  function roomAt({ object, point }) {
    if (level) {
      if (Math.abs(point.x) > 4.6 || point.z < -2.3 || point.z > 3.6) return '';
      return level.rooms[point.x < level.split ? 0 : 1];
    }
    const id = object.userData.area;
    if (id !== 'house') return id;
    return point.y < 0 ? 'basement' : point.y < 2.45 ? (point.x < 0.4 ? 'living' : 'kitchen') : point.x < 1 ? 'bedrooms' : 'bathroom';
  }
  canvas.addEventListener('pointercancel', (e) => fingers.delete(e.pointerId));
  canvas.addEventListener('wheel', (e) => { if (!e.ctrlKey) return; e.preventDefault(); setZoom(zoom * (1 + e.deltaY * 0.004)); }, { passive: false });

  // ---- Drawing ----
  let visible = true, last = 0, settled = false;
  const watcher = new IntersectionObserver(([e]) => { visible = e.isIntersecting; });
  watcher.observe(canvas);
  function frame(t) {
    requestAnimationFrame(frame);
    if (!visible) return;
    const dt = Math.min(0.05, (t - last) / 1000 || 0);
    last = t;
    if (!calm) clock += dt;
    const ease = calm ? 1 : 1 - Math.exp(-dt * 4.5);
    for (const k in now) now[k] += (goal[k] - now[k]) * ease;
    // The front lifts off while the front lawn drops away
    parts.lid.position.y = now.open * 14;
    parts.lawn.position.y = -now.open * 14;
    parts.door.position.y = now.door * 9;
    for (const [id, k] of [['lid', now.open], ['lawn', now.open], ['door', now.door]]) parts[id].visible = k < 0.985;
    const moving = Math.abs(goal.open - now.open) + Math.abs(goal.door - now.door) + Math.abs(goal.cut - now.cut) > 0.002;
    cut.constant = now.cut > 8.9 ? 100 : now.cut;
    for (const [id, f] of Object.entries(FLOORS)) parts[id].visible = level === f && Math.abs(now.cut - f.cut) < 0.03;
    if (moving || !settled) renderer.shadowMap.needsUpdate = true;
    settled = !moving;
    const yaw = now.yaw + (fingers.size ? 0 : Math.sin(clock * 0.35) * 0.035);
    camera.position.set(now.x + Math.sin(yaw) * Math.cos(now.pitch) * now.r, now.y + Math.sin(now.pitch) * now.r, now.z + Math.cos(yaw) * Math.cos(now.pitch) * now.r);
    camera.lookAt(now.x, now.y, now.z);
    for (const a of Object.values(areas)) {
      a.on += (a.want - a.on) * ease;
      for (const m of Object.values(a.mats)) m.emissiveIntensity = m.userData.glow * (0.03 + a.on) + (m.userData.map || a.id === 'yard' ? 0 : a.on * now.open * 0.1);
      if (a.lamp) a.lamp.intensity = a.on * 5;
    }
    for (const p of puffs) {
      p.visible = now.cut > 8.9;
      const s = (p.userData.t + clock * 0.12) % 1;
      p.position.set(-0.7 + Math.sin(s * 5) * 0.15 + s * 0.7, 7.3 + s * 1.9, -0.3);
      p.scale.setScalar(0.5 + s * 1.5);
      p.material.opacity = 0.42 * Math.sin(s * Math.PI);
    }
    renderer.render(scene, camera);
    onMove();
  }
  requestAnimationFrame(frame);

  // Where each area's label floats
  const PINS = { house: [0, 7.9, 0.5], roof: [0, 5, 2], bedrooms: [-2.5, 3.5, 3.2], bathroom: [2.5, 3.5, 3.2], living: [-2.6, 0.55, 3.6], kitchen: [2.5, 0.55, 3.6], basement: [-1.7, -0.75, 4.2], garage: [-7, 3.1, -5.6], yard: [-4.5, -0.4, 8.4] };
  const PINS_OPEN = { ...PINS, roof: [0, 6, 0.5], garage: [-7, 1.4, 2], yard: [5.9, 0.1, 3] };
  const PINS_ABOVE = { bedrooms: [-1.6, 2.6, 1.5], bathroom: [2.6, 2.6, 1.7], living: [-2, 0.1, 2.2], kitchen: [2.4, 0.1, 2.2], basement: [0, -2.2, 2] };
  const v = new T.Vector3();
  return {
    focus,
    open,
    floor,
    // { area: 0 dark | 1 lights on }
    light(states) { for (const [id, a] of Object.entries(areas)) a.want = states[id] || 0; areas.house.want = Object.values(states).some(Boolean) ? 1 : 0; },
    // Where an area's label goes, in pixels from the top left of the canvas
    project(id) {
      v.set(...((level && PINS_ABOVE[id]) || (goal.open ? PINS_OPEN : PINS)[id]));
      v.project(camera);
      return [((v.x + 1) / 2) * w, ((1 - v.y) / 2) * h];
    },
  };
};
