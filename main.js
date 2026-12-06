import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { IMAGES } from './images.js';
import { MODEL_FILES } from './models.js';

/* ------------------------------------------------------------------ */
/*  Tuning - tweak these to change how the movement feels              */
/* ------------------------------------------------------------------ */
const CFG = {
  handRadius: 0.07,      // size of the hand collision sphere (m)
  skin: 0.003,           // tiny buffer so resting hands don't flicker
  gravity: 9.8,          // m/s^2
  velocityScale: 1.1,    // launch strength on release (like gtag's jump multiplier)
  maxSpeed: 7,           // max launch speed (m/s)
  historyFrames: 6,      // frames averaged to get release velocity
  worldHalfSize: 30,     // baseplate is 60 x 60 m
  snapTurnDeg: 45,       // right thumbstick snap turn
  headMinHeight: 0.2,    // head can't go below this height
};

/* ------------------------------------------------------------------ */
/*  Renderer / scene                                                   */
/* ------------------------------------------------------------------ */
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
document.body.appendChild(renderer.domElement);
document.body.appendChild(VRButton.createButton(renderer));

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87c8ff);
scene.fog = new THREE.Fog(0x87c8ff, 25, 80);

const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 200);
camera.position.set(0, 1.6, 0); // desktop preview height; VR overrides this

// The "rig" is the player body. Moving the rig moves the player.
const rig = new THREE.Group();
rig.add(camera);
scene.add(rig);

scene.add(new THREE.HemisphereLight(0xffffff, 0x55704f, 1.1));
const sun = new THREE.DirectionalLight(0xffffff, 1.2);
sun.position.set(10, 20, 5);
scene.add(sun);

/* ------------------------------------------------------------------ */
/*  Baseplate                                                          */
/* ------------------------------------------------------------------ */
function makeGridTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#5a9e5a';
  g.fillRect(0, 0, 128, 128);
  g.strokeStyle = '#3f7a3f';
  g.lineWidth = 4;
  g.strokeRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(CFG.worldHalfSize, CFG.worldHalfSize); // 2 m tiles
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

const baseplate = new THREE.Mesh(
  new THREE.PlaneGeometry(CFG.worldHalfSize * 2, CFG.worldHalfSize * 2),
  new THREE.MeshLambertMaterial({ map: makeGridTexture() })
);
baseplate.rotation.x = -Math.PI / 2;
scene.add(baseplate);

// Decorative pillars around the edge so you can feel your speed.
// (Not collidable yet - that's the next step.)
const pillarColors = [0xff5e5e, 0xffb84d, 0xfff25e, 0x6bff6b, 0x5ec8ff, 0xa97bff];
for (let i = 0; i < 12; i++) {
  const a = (i / 12) * Math.PI * 2;
  const pillar = new THREE.Mesh(
    new THREE.CylinderGeometry(0.6, 0.6, 8, 16),
    new THREE.MeshLambertMaterial({ color: pillarColors[i % pillarColors.length] })
  );
  pillar.position.set(Math.cos(a) * 24, 4, Math.sin(a) * 24);
  scene.add(pillar);
}

/* ------------------------------------------------------------------ */
/*  Hands                                                              */
/* ------------------------------------------------------------------ */
const hands = [0, 1].map((i) => {
  const grip = renderer.xr.getControllerGrip(i);
  const controller = renderer.xr.getController(i);
  rig.add(grip, controller);

  const mesh = new THREE.Mesh(
    new THREE.SphereGeometry(CFG.handRadius, 24, 16),
    new THREE.MeshLambertMaterial({ color: 0xcccccc })
  );
  mesh.visible = false;
  scene.add(mesh);

  const hand = {
    grip, mesh,
    source: null,
    active: false,
    touching: false,
    hasPrev: false,
    prevLocal: new THREE.Vector3(),
  };

  controller.addEventListener('connected', (e) => {
    hand.source = e.data;
    hand.active = true;
    hand.hasPrev = false;
    mesh.visible = true;
    mesh.material.color.set(e.data.handedness === 'left' ? 0xff7a3d : 0x3da5ff);
  });
  controller.addEventListener('disconnected', () => {
    hand.source = null;
    hand.active = false;
    mesh.visible = false;
  });
  return hand;
});

function buzz(hand) {
  const gp = hand.source && hand.source.gamepad;
  if (!gp) return;
  try {
    if (gp.hapticActuators && gp.hapticActuators[0]) gp.hapticActuators[0].pulse(0.4, 40);
    else if (gp.vibrationActuator) gp.vibrationActuator.playEffect('dual-rumble', { duration: 40, strongMagnitude: 0.4, weakMagnitude: 0.4 });
  } catch (_) { /* haptics are optional */ }
}

/* ------------------------------------------------------------------ */
/*  Gorilla Tag style locomotion                                       */
/*                                                                     */
/*  - A hand "touches" when its sphere dips into the ground.           */
/*  - While touching, the body moves opposite to the hand's motion     */
/*    (so you push yourself along).                                    */
/*  - Letting go launches you with the averaged push velocity.         */
/*  - Otherwise you're in free-fall under gravity.                     */
/* ------------------------------------------------------------------ */
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _move = new THREE.Vector3();
const velocity = new THREE.Vector3();
const history = [];
let wasTouching = false;

function worldOf(local, out) {
  out.copy(local);
  return rig.localToWorld(out);
}

function updateLocomotion(dt) {
  rig.updateMatrixWorld(true);
  const R = CFG.handRadius;

  // 1) Which hands are touching the ground, and how far did they move?
  _move.set(0, 0, 0);
  let count = 0;
  for (const h of hands) {
    if (!h.active) continue;
    const local = h.grip.position; // position in tracking space (relative to rig)
    worldOf(local, _v);
    const hit = _v.y < R + CFG.skin;
    if (hit) {
      if (h.hasPrev) {
        _d.copy(local).sub(h.prevLocal).applyQuaternion(rig.quaternion);
        _move.sub(_d); // move opposite to the hand
      }
      count++;
      if (!h.touching) buzz(h);
    }
    h.touching = hit;
    h.prevLocal.copy(local);
    h.hasPrev = true;
  }

  const touching = count > 0;

  // 2) Move the body
  if (touching) {
    _move.divideScalar(count);
    rig.position.add(_move);
    history.push(_move.clone().divideScalar(dt));
    if (history.length > CFG.historyFrames) history.shift();
    velocity.set(0, 0, 0);
  } else {
    if (wasTouching && history.length) {
      // Just let go: launch with the average recent push velocity
      velocity.set(0, 0, 0);
      for (const v of history) velocity.add(v);
      velocity.divideScalar(history.length).multiplyScalar(CFG.velocityScale);
      if (velocity.length() > CFG.maxSpeed) velocity.setLength(CFG.maxSpeed);
      history.length = 0;
    }
    velocity.y = Math.max(velocity.y - CFG.gravity * dt, -25);
    rig.position.addScaledVector(velocity, dt);
  }
  wasTouching = touching;
  rig.updateMatrixWorld(true);

  // 3) Push the rig up if a hand ended up inside the ground
  let push = 0;
  for (const h of hands) {
    if (!h.active) continue;
    worldOf(h.grip.position, _v);
    push = Math.max(push, R - _v.y);
  }
  if (push > 0) {
    rig.position.y += push;
    rig.updateMatrixWorld(true);
  }

  // 4) Keep the head above the floor
  worldOf(camera.position, _v);
  if (_v.y < CFG.headMinHeight) {
    rig.position.y += CFG.headMinHeight - _v.y;
    if (velocity.y < 0) velocity.y = 0;
    rig.updateMatrixWorld(true);
  }

  // 5) Keep the player on the baseplate
  const lim = CFG.worldHalfSize - 1;
  rig.position.x = THREE.MathUtils.clamp(rig.position.x, -lim, lim);
  rig.position.z = THREE.MathUtils.clamp(rig.position.z, -lim, lim);
  rig.updateMatrixWorld(true);

  // 6) Place the visible hand spheres (they rest on the ground instead of sinking in)
  for (const h of hands) {
    if (!h.active) continue;
    worldOf(h.grip.position, _v);
    h.mesh.position.set(_v.x, Math.max(_v.y, R), _v.z);
  }
}

/* ------------------------------------------------------------------ */
/*  Extras: snap turn (right stick) and reset (B / Y button)           */
/* ------------------------------------------------------------------ */
let turnLatch = false;
let resetLatch = false;

function handleInput() {
  let stickX = 0;
  let resetPressed = false;
  for (const h of hands) {
    const gp = h.source && h.source.gamepad;
    if (!gp) continue;
    if (h.source.handedness === 'right' && gp.axes.length >= 4) stickX = gp.axes[2];
    if (gp.buttons[5] && gp.buttons[5].pressed) resetPressed = true;
  }

  if (Math.abs(stickX) > 0.7 && !turnLatch) {
    turnLatch = true;
    const angle = -Math.sign(stickX) * THREE.MathUtils.degToRad(CFG.snapTurnDeg);
    // rotate around the player's head so the view turns in place
    worldOf(camera.position, _v);
    _d.copy(rig.position).sub(_v).applyAxisAngle(new THREE.Vector3(0, 1, 0), angle);
    rig.position.copy(_v).add(_d);
    rig.rotation.y += angle;
  } else if (Math.abs(stickX) < 0.3) {
    turnLatch = false;
  }

  if (resetPressed && !resetLatch) {
    resetLatch = true;
    resetPlayer();
  } else if (!resetPressed) {
    resetLatch = false;
  }
}

function resetPlayer() {
  rig.position.set(0, 0, 0);
  rig.rotation.set(0, 0, 0);
  velocity.set(0, 0, 0);
  history.length = 0;
  wasTouching = false;
}

/* ------------------------------------------------------------------ */
/*  Main loop                                                          */
/* ------------------------------------------------------------------ */
renderer.xr.addEventListener('sessionstart', () => {
  resetPlayer();
  const info = document.getElementById('info');
  if (info) info.style.display = 'none';
});
renderer.xr.addEventListener('sessionend', () => {
  const info = document.getElementById('info');
  if (info) info.style.display = '';
});

/* ------------------------------------------------------------------ */
/*  Monkey NPC                                                         */
/*                                                                     */
/*  - Wanders to random spots on the baseplate.                        */
/*  - Its head follows you once you're within lookDist.                */
/*  - Inside stopDist it stops walking and turns to face you.          */
/*  - It walks off again once you're farther than resumeDist.          */
/* ------------------------------------------------------------------ */
const MONKEY = {
  scale: 0.9,
  walkSpeed: 1.3,      // m/s
  turnSpeed: 3.0,      // rad/s (how fast the body turns)
  lookDist: 10,        // head follows you inside this distance (m)
  stopDist: 3,         // stops and faces you inside this distance (m)
  resumeDist: 4.5,     // starts walking again beyond this distance (m)
  wanderRadius: 18,    // stays inside this so it never walks into the pillars
  spawn: [0, -8],      // x, z start position
};

function buildMonkey() {
  const fur = new THREE.MeshLambertMaterial({ color: 0x6b4423 });
  const skin = new THREE.MeshLambertMaterial({ color: 0xd9b38c });
  const dark = new THREE.MeshLambertMaterial({ color: 0x111111 });
  const part = (geo, mat, x, y, z, parent) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  };

  const group = new THREE.Group(); // the monkey faces +Z

  // torso + belly
  part(new THREE.CapsuleGeometry(0.2, 0.3, 6, 16), fur, 0, 0.7, 0, group);
  const belly = part(new THREE.SphereGeometry(0.15, 16, 12), skin, 0, 0.66, 0.14, group);
  belly.scale.set(1, 1.3, 0.6);

  // head (separate pivot so it can look at you)
  const head = new THREE.Group();
  head.position.set(0, 1.18, 0);
  head.rotation.order = 'YXZ';
  group.add(head);
  part(new THREE.SphereGeometry(0.18, 20, 16), fur, 0, 0, 0, head);
  const face = part(new THREE.SphereGeometry(0.13, 16, 12), skin, 0, -0.01, 0.1, head);
  face.scale.set(1.1, 1, 0.7);
  part(new THREE.SphereGeometry(0.075, 16, 12), skin, 0, -0.06, 0.15, head); // muzzle
  for (const s of [-1, 1]) {
    part(new THREE.SphereGeometry(0.03, 10, 8), dark, s * 0.06, 0.03, 0.18, head);   // eyes
    part(new THREE.SphereGeometry(0.07, 12, 10), fur, s * 0.19, 0.02, 0, head);      // ears
    part(new THREE.SphereGeometry(0.045, 12, 10), skin, s * 0.19, 0.02, 0.03, head); // inner ears
  }

  // arms and legs hang from pivots at the shoulders / hips so they can swing
  const makeArm = (s) => {
    const p = new THREE.Group();
    p.position.set(s * 0.27, 0.95, 0);
    group.add(p);
    part(new THREE.CapsuleGeometry(0.055, 0.4, 4, 10), fur, 0, -0.26, 0, p);
    part(new THREE.SphereGeometry(0.07, 12, 10), skin, 0, -0.54, 0, p);
    return p;
  };
  const makeLeg = (s) => {
    const p = new THREE.Group();
    p.position.set(s * 0.12, 0.4, 0);
    group.add(p);
    part(new THREE.CapsuleGeometry(0.075, 0.22, 4, 10), fur, 0, -0.2, 0, p);
    const foot = part(new THREE.SphereGeometry(0.08, 12, 10), skin, 0, -0.35, 0.04, p);
    foot.scale.set(1, 0.6, 1.4);
    return p;
  };

  // tail
  const tail = new THREE.Group();
  tail.position.set(0, 0.45, -0.18);
  group.add(tail);
  part(new THREE.CapsuleGeometry(0.03, 0.5, 4, 8), fur, 0, 0.28, 0, tail);

  group.scale.setScalar(MONKEY.scale);
  return { group, head, tail, armL: makeArm(-1), armR: makeArm(1), legL: makeLeg(-1), legR: makeLeg(1) };
}

const monkey = Object.assign(buildMonkey(), {
  yaw: Math.atan2(-MONKEY.spawn[0], -MONKEY.spawn[1]), // starts facing the middle of the baseplate
  phase: 0,
  walkBlend: 0,        // 0 = standing, 1 = full walk animation
  watching: false,     // true while stopped and facing the player
  pauseT: 0.5,         // idle time before picking the next walk target
  target: new THREE.Vector3(),
});
monkey.group.position.set(MONKEY.spawn[0], 0, MONKEY.spawn[1]);
scene.add(monkey.group);

function pickMonkeyTarget() {
  const p = monkey.group.position;
  do {
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * MONKEY.wanderRadius;
    monkey.target.set(Math.cos(a) * r, 0, Math.sin(a) * r);
  } while (monkey.target.distanceTo(p) < 3);
}
pickMonkeyTarget();

const _mp = new THREE.Vector3();
const _mt = new THREE.Vector3();
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

function updateMonkey(dt) {
  const m = monkey;
  const pos = m.group.position;

  camera.getWorldPosition(_mp); // where your head is
  const dx = _mp.x - pos.x;
  const dz = _mp.z - pos.z;
  const dist = Math.hypot(dx, dz);

  // stop when you get close, resume once you back off (gap avoids flickering)
  if (!m.watching && dist < MONKEY.stopDist) m.watching = true;
  else if (m.watching && dist > MONKEY.resumeDist) { m.watching = false; m.pauseT = 0.3; }

  // decide what to do this frame
  let wantYaw = null;
  let wantsToWalk = false;
  if (m.watching) {
    wantYaw = Math.atan2(dx, dz);              // face the player
  } else if (m.pauseT > 0) {
    m.pauseT -= dt;                            // standing around
  } else {
    const tx = m.target.x - pos.x;
    const tz = m.target.z - pos.z;
    if (Math.hypot(tx, tz) < 0.3) {            // arrived
      m.pauseT = 1 + Math.random() * 2.5;
      pickMonkeyTarget();
    } else {
      wantYaw = Math.atan2(tx, tz);
      wantsToWalk = true;
    }
  }

  // turn, then walk once roughly facing the right way
  let walking = false;
  if (wantYaw !== null) {
    const step = MONKEY.turnSpeed * dt;
    m.yaw += THREE.MathUtils.clamp(wrapAngle(wantYaw - m.yaw), -step, step);
    if (wantsToWalk && Math.abs(wrapAngle(wantYaw - m.yaw)) < 0.5) {
      walking = true;
      pos.x += Math.sin(m.yaw) * MONKEY.walkSpeed * dt;
      pos.z += Math.cos(m.yaw) * MONKEY.walkSpeed * dt;
      const lim = CFG.worldHalfSize - 2;
      pos.x = THREE.MathUtils.clamp(pos.x, -lim, lim);
      pos.z = THREE.MathUtils.clamp(pos.z, -lim, lim);
    }
  }
  m.group.rotation.y = m.yaw;

  // walk / idle animation
  m.walkBlend += ((walking ? 1 : 0) - m.walkBlend) * (1 - Math.exp(-dt * 8));
  m.phase += dt * MONKEY.walkSpeed * 5.5 * m.walkBlend;
  const sw = Math.sin(m.phase) * m.walkBlend;
  const t = performance.now() / 1000;
  const idle = 1 - m.walkBlend;
  m.legL.rotation.x = sw * 0.7;
  m.legR.rotation.x = -sw * 0.7;
  m.armL.rotation.x = -sw * 0.6 + Math.sin(t * 1.5) * 0.05 * idle;
  m.armR.rotation.x = sw * 0.6 - Math.sin(t * 1.5) * 0.05 * idle;
  m.tail.rotation.x = -0.9;
  m.tail.rotation.z = Math.sin(t * 2) * 0.3;
  pos.y = Math.abs(Math.sin(m.phase)) * 0.03 * m.walkBlend;

  // head follows you (limited so it can't spin all the way around)
  let ty = 0;
  let tp = 0;
  if (dist < MONKEY.lookDist) {
    m.group.updateMatrixWorld(true);
    _mt.copy(_mp);
    m.group.worldToLocal(_mt);
    _mt.sub(m.head.position);
    ty = THREE.MathUtils.clamp(Math.atan2(_mt.x, _mt.z), -1.3, 1.3);
    tp = THREE.MathUtils.clamp(-Math.atan2(_mt.y, Math.hypot(_mt.x, _mt.z)), -0.5, 0.5);
  }
  const hk = 1 - Math.exp(-dt * 10);
  m.head.rotation.y += (ty - m.head.rotation.y) * hk;
  m.head.rotation.x += (tp - m.head.rotation.x) * hk;

  animateMonkeyModel(dt, sw, idle, t);
}

/* ------------------------------------------------------------------ */
/*  Custom FBX models (monkey NPC + your player body)                  */
/*  Pack credit: Gray!?, Tomzap27, Klombogt                            */
/* ------------------------------------------------------------------ */
const MODELS = {
  npc: 'simon_spooky_brother.fbx',      // swap for simon_plus_blud.fbx / simon_special_brother.fbx
  player: 'simon_plus_blud.fbx',
  npcHeight: 1.3,                       // metres
  playerHeight: 1.3,
  eyeDrop: 0.15,                        // how far the top of your body sits below your eyes
  upright: -Math.PI / 2,                // models export lying down; this stands them up (try 0 or Math.PI/2 if wrong)
  faceYaw: Math.PI,                     // set to 0 if the model walks backwards
  swingAxis: new THREE.Vector3(1, 0, 0),// arm swing axis; try (0,0,1) if the arms swing sideways
  swingAmount: 0.6,                     // radians
};

// The FBX files point at textures on the author's PC; serve them from images.js instead
const fbxManager = new THREE.LoadingManager();
fbxManager.setURLModifier((url) => {
  if (/\.(png|jpe?g)$/i.test(url)) {
    const name = decodeURIComponent(url).split(/[\\/]/).pop().replace(/ /g, '_');
    return IMAGES[name] || url;
  }
  return url;
});
const fbxLoader = new FBXLoader(fbxManager);

// Models live in models.js as base64 text; decode and parse them (no file downloads needed)
function loadFbx(file, onLoad, _progress, onError) {
  try {
    const b64 = MODEL_FILES[file];
    if (!b64) throw new Error('No model named ' + file + ' in models.js');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    onLoad(fbxLoader.parse(bytes.buffer, ''));
  } catch (err) {
    onError(err);
  }
}

const furTex = new THREE.TextureLoader().load(IMAGES['fur.png']);
furTex.colorSpace = THREE.SRGBColorSpace;
for (const h of hands) { h.mesh.material.map = furTex; h.mesh.material.needsUpdate = true; } // furry hands

const findBone = (obj, name) => {
  const key = name.replace(/[._\s]/g, '');
  let found = null;
  obj.traverse((o) => { if (o.isBone && o.name.replace(/[._\s]/g, '') === key) found = o; });
  return found;
};

// Loads a model, stands it up, scales it to `height`, and puts its feet at y = 0 (centered on x/z)
function loadModel(file, height, done) {
  loadFbx(file, (obj) => {
    obj.traverse((o) => {
      if (!o.isMesh) return;
      o.frustumCulled = false;
      for (const mat of [].concat(o.material)) if (mat.map) mat.map.colorSpace = THREE.SRGBColorSpace;
    });
    const tilt = new THREE.Group(); tilt.rotation.x = MODELS.upright; tilt.add(obj);
    const face = new THREE.Group(); face.rotation.y = MODELS.faceYaw; face.add(tilt);
    const holder = new THREE.Group(); holder.add(face);

    holder.updateMatrixWorld(true);
    const size = new THREE.Box3().setFromObject(holder).getSize(new THREE.Vector3());
    face.scale.setScalar(height / size.y);
    holder.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(holder);
    const c = box.getCenter(new THREE.Vector3());
    face.position.set(-c.x, -box.min.y, -c.z);

    // the pack ships one short pose animation; play it so the arms aren't left in a T-pose
    const mixer = obj.animations.length ? new THREE.AnimationMixer(obj) : null;
    if (mixer) mixer.clipAction(obj.animations[0]).play();
    done({ holder, obj, mixer });
  }, undefined, (err) => console.warn('Could not load ' + file, err));
}

/* --- monkey NPC uses the model (the shape-built monkey stays as a fallback if loading fails) --- */
const _q = new THREE.Quaternion();
loadModel(MODELS.npc, MODELS.npcHeight, (m) => {
  monkey.group.children.forEach((c) => { c.visible = false; });
  monkey.group.scale.setScalar(1);
  monkey.group.add(m.holder);
  m.arms = [['Bone.004.L', 1], ['Bone.004.R', -1]].map(([n, sign]) => {
    const b = findBone(m.obj, n);
    return b && { b, sign, base: b.quaternion.clone() };
  }).filter(Boolean);
  monkey.model = m;
});

function animateMonkeyModel(dt, sw, idle, t) {
  const m = monkey.model;
  if (!m) return;
  if (m.mixer) m.mixer.update(dt);
  const ang = sw * MODELS.swingAmount + Math.sin(t * 1.5) * 0.04 * idle;
  for (const a of m.arms) {
    if (!m.mixer) a.b.quaternion.copy(a.base);   // no clip: start from the rest pose each frame
    a.b.quaternion.multiply(_q.setFromAxisAngle(MODELS.swingAxis, ang * a.sign));
  }
  m.holder.rotation.x = 0.1 * monkey.walkBlend;  // lean forward while walking
}

/* --- your player body: follows your head and turns where you look --- */
const player = { model: null };
loadModel(MODELS.player, MODELS.playerHeight, (m) => { scene.add(m.holder); player.model = m; });
const _hp = new THREE.Vector3();
const _fw = new THREE.Vector3();

function updatePlayerBody(dt) {
  const m = player.model;
  if (!m) return;
  camera.getWorldPosition(_hp);
  camera.getWorldDirection(_fw);
  if (Math.hypot(_fw.x, _fw.z) > 0.2) m.holder.rotation.y = Math.atan2(_fw.x, _fw.z);
  m.holder.position.set(_hp.x, _hp.y - MODELS.eyeDrop - MODELS.playerHeight, _hp.z);
  if (m.mixer) m.mixer.update(dt);
}

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const dt = THREE.MathUtils.clamp(clock.getDelta(), 1 / 240, 0.05);
  if (renderer.xr.isPresenting) {
    handleInput();
    updateLocomotion(dt);
  }
  updateMonkey(dt);
  updatePlayerBody(dt);
  renderer.render(scene, camera);
});

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});
