/* ==========================================================================
   The scene: a first-person dungeon corridor, unlit and vertex-painted.

   Nothing here knows about scores or the SDK. main.js drives the fight and
   calls the methods on the returned scene object to move and light up the
   picture.

   Light & shadows: there are none. Every surface is a vertex-painted low-poly
   mesh rendered unlit (see models.js), so the painted top-light / bottom-dark
   gradients, the warm torch pools baked into the walls and floor, and the
   blue/red glow tints are the entire lighting model. castShadows is false on
   every mesh instance and no lights exist in the app.
   ========================================================================== */
import {
	AppBase, AppOptions, createGraphicsDevice, Entity, Color, Vec3, Mesh, MeshInstance,
	FOG_LINEAR, RenderComponentSystem, CameraComponentSystem, FILLMODE_FILL_WINDOW, RESOLUTION_AUTO,
} from 'playcanvas';
import { createUnlitMaterial, setMaterialTint, createModel, getModelMeshes } from './models.js';

const CAMERA_FOV = 58;
const CAMERA_HEIGHT = 1.55;

/** Per-monster staging: how far away it stands, how big, where the aura sits. */
export const MONSTERS = {
	skeleton: { name: 'Skeleton Warrior', dist: 4.55, scale: 1.0, crownOnHead: true, lunge: 0.95, auraY: 1.3, auraSize: 2.7 },
	rat: { name: 'Giant Rat', dist: 4.45, scale: 1.08, crownOnHead: true, lunge: 0.95, auraY: 1.0, auraSize: 2.7 },
	spider: { name: 'Black Spider', dist: 5.0, scale: 0.86, crownOnHead: true, lunge: 1.15, auraY: 0.95, auraSize: 2.9 },
	slime: { name: 'Slime Cube', dist: 4.4, scale: 1.1, crownOnHead: false, lunge: 1.0, auraY: 0.9, auraSize: 2.5 },
	ogre: { name: 'Green Ogre', dist: 5.0, scale: 0.9, crownOnHead: true, lunge: 0.9, auraY: 1.6, auraSize: 3.0 },
	wizard: { name: 'Skeleton Wizard', dist: 4.65, scale: 1.0, crownOnHead: true, lunge: 0.95, auraY: 1.5, auraSize: 2.8 },
	mimic: { name: 'Mimic Chest', dist: 4.35, scale: 1.14, crownOnHead: true, lunge: 1.0, auraY: 1.0, auraSize: 2.6 },
};

export const MONSTER_IDS = ['skeleton', 'rat', 'spider', 'slime', 'ogre', 'wizard', 'mimic'];

// State durations the visuals need to stay in step with main.js's fight logic.
const T = {
	enter: 0.7, idle: 0.60, windup: 0.50, lunge: 0.20, recover: 0.45, recBlocked: 0.50, opening: 1.0, gap: 0.12, dying: 0.62,
};

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const easeOut = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
const easeIn = (t) => t * t;
const smooth = (t) => t * t * (3 - 2 * t);

/* ---- tiny runtime meshes (glow billboard + particle diamond) -------------- */
function makeGlowMesh(device, grid = 8) {
	// A square facing +Z with a radial vertex-colour falloff. With additive
	// blending the black rim adds nothing, so no texture or alpha is needed.
	const n = grid + 1;
	const pos = [], col = [], nrm = [];
	const idx = [];
	for (let j = 0; j < n; j++) {
		for (let i = 0; i < n; i++) {
			const u = (i / grid) * 2 - 1, v = (j / grid) * 2 - 1;
			pos.push(u, v, 0);
			nrm.push(0, 0, 1);
			const r = Math.min(1, Math.hypot(u, v));
			const f = Math.pow(1 - r, 1.8);
			col.push(f, f, f, 1);
		}
	}
	for (let j = 0; j < grid; j++) {
		for (let i = 0; i < grid; i++) {
			const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
			idx.push(a, c, b, b, c, d);
		}
	}
	const mesh = new Mesh(device);
	mesh.setPositions(new Float32Array(pos));
	mesh.setNormals(new Float32Array(nrm));
	mesh.setColors(new Float32Array(col), 4);
	mesh.setIndices(new Uint16Array(idx));
	mesh.update();
	return mesh;
}

function makeDiamondMesh(device) {
	const pos = [0, 0.5, 0, 0.34, 0, 0, 0, -0.5, 0, -0.34, 0, 0, 0, 0, 0.34, 0, 0, -0.34];
	const tris = [
		0, 4, 1, 0, 1, 5, 0, 5, 3, 0, 3, 4,
		2, 1, 4, 2, 5, 1, 2, 3, 5, 2, 4, 3,
	];
	const p = new Float32Array(tris.length * 3);
	const c = new Float32Array(tris.length * 4);
	const nrm = new Float32Array(tris.length * 3);
	for (let i = 0; i < tris.length; i++) {
		p[i * 3] = pos[tris[i] * 3];
		p[i * 3 + 1] = pos[tris[i] * 3 + 1];
		p[i * 3 + 2] = pos[tris[i] * 3 + 2];
		c[i * 4] = 1; c[i * 4 + 1] = 1; c[i * 4 + 2] = 1; c[i * 4 + 3] = 1;
		nrm[i * 3] = 0; nrm[i * 3 + 1] = 1; nrm[i * 3 + 2] = 0;
	}
	const mesh = new Mesh(device);
	mesh.setPositions(p);
	mesh.setNormals(nrm);
	mesh.setColors(c, 4);
	mesh.update();
	return mesh;
}

/* ---- torch positions (must match the pools painted into the corridor) ----- */
const TORCH_SPOTS = [
	[-1, 2.5], [1, 6.3], [-1, 10.1], [1, 13.9], [-1, 16.9], [-1, 18.8], [1, 18.8],
];

const PROP_LAYOUT = [
	// [model, x, y, z, rotationYDegrees, scale]
	['barrel', -1.18, 0, -3.15, 18, 1.0],
	['barrel', -1.21, 0, -3.82, -30, 0.88],
	['crate', 1.16, 0, -3.1, -14, 1.0],
	['crate', 1.2, 0, -3.8, 12, 0.82],
	['crate', 1.2, 0, -12.1, -20, 0.95],
	['barrel', -1.18, 0, -12.7, 40, 1.0],
	['bones', -1.08, 0.02, -6.4, 24, 1.1],
	['bones', 1.1, 0.02, -9.55, -52, 1.0],
	['bones', -1.12, 0.02, -14.9, 8, 1.0],
	['stub', 1.12, 0, -15.4, 0, 1.1],
	['banner', 1.5, 0.82, -5.15, -90, 1.0],
	['banner', -1.5, 0.82, -5.15, 90, 1.0],
	['banner', 1.5, 0.82, -11.6, -90, 0.95],
	['banner', -1.5, 0.82, -11.6, 90, 0.95],
];

export async function createScene(canvas, { rng = Math.random } = {}) {
	const device = await createGraphicsDevice(canvas, {
		deviceTypes: ['webgl2'],
		antialias: true,
		alpha: false,
		powerPreference: 'high-performance',
	});
	device.maxPixelRatio = Math.min(window.devicePixelRatio || 1, 2);

	const options = new AppOptions();
	options.graphicsDevice = device;
	options.componentSystems = [RenderComponentSystem, CameraComponentSystem];
	options.resourceHandlers = [];

	const app = new AppBase(canvas);
	app.init(options);
	app.setCanvasFillMode(FILLMODE_FILL_WINDOW);
	app.setCanvasResolution(RESOLUTION_AUTO);
	app.maxDeltaTime = 0.05;

	// No lights, ever. The scene is drawn unlit from vertex colours.
	app.scene.ambientLight = new Color(0, 0, 0);
	const fog = app.scene.fog;
	fog.type = FOG_LINEAR;
	fog.color = new Color(0.022, 0.026, 0.052);
	fog.start = 6.5;
	fog.end = 24;

	/* ---- camera -------------------------------------------------------- */
	const camera = new Entity('camera');
	camera.addComponent('camera', {
		clearColor: new Color(0.022, 0.026, 0.052),
		fov: CAMERA_FOV,
		nearClip: 0.04,
		farClip: 46,
	});
	camera.setLocalPosition(0, CAMERA_HEIGHT, 0);
	camera.setLocalEulerAngles(-3.5, 0, 0);
	app.root.addChild(camera);

	/* ---- materials ----------------------------------------------------- */
	const envMat = createUnlitMaterial({ tint: [0.88, 0.88, 0.96] });
	const torchFlameMat = createUnlitMaterial({ tint: [1.2, 1.08, 0.95], fog: false });
	const haloMat = createUnlitMaterial({ tint: [1.3, 0.62, 0.22], additive: true, fog: false });

	const glowMesh = makeGlowMesh(device);
	const diamondMesh = makeDiamondMesh(device);

	const particleMats = {
		white: createUnlitMaterial({ tint: [2.3, 2.3, 2.4], fog: false }),
		blue: createUnlitMaterial({ tint: [0.55, 1.2, 2.8], fog: false }),
		red: createUnlitMaterial({ tint: [2.8, 0.55, 0.35], fog: false }),
		gold: createUnlitMaterial({ tint: [2.5, 1.85, 0.55], fog: false }),
		orange: createUnlitMaterial({ tint: [2.6, 1.1, 0.3], fog: false }),
	};

	/* ---- corridor + props ---------------------------------------------- */
	for (const id of ['corridor_floor', 'corridor_wall_left', 'corridor_wall_right', 'corridor_ceiling', 'corridor_end']) {
		const m = createModel(app, device, id, envMat);
		app.root.addChild(m.root);
	}
	for (const [id, x, y, z, ry, s] of PROP_LAYOUT) {
		const m = createModel(app, device, id, envMat);
		m.root.setLocalPosition(x, y, z);
		m.root.setLocalEulerAngles(0, ry, 0);
		m.root.setLocalScale(s, s, s);
		app.root.addChild(m.root);
	}

	/* ---- torches: painted pools + flickering flame + halo --------------- */
	const torches = [];
	for (const [side, d] of TORCH_SPOTS) {
		const baseX = side * 1.52, baseY = 1.85, baseZ = -d;
		const t = createModel(app, device, 'torch', envMat);
		t.root.setLocalPosition(baseX, baseY, baseZ);
		t.root.setLocalEulerAngles(0, 0, side < 0 ? 90 : -90);
		app.root.addChild(t.root);
		const fx = baseX - side * 0.44, fy = baseY + 0.7, fz = baseZ;
		const flame = createModel(app, device, 'flame', torchFlameMat);
		flame.root.setLocalPosition(fx, fy + 0.2, fz);
		app.root.addChild(flame.root);
		const halo = new Entity('torchHalo');
		halo.addComponent('render', {
			meshInstances: [new MeshInstance(glowMesh, haloMat)], castShadows: false, receiveShadows: false,
		});
		halo.setLocalPosition(fx, fy + 0.16, fz + 0.12);
		halo.setLocalScale(1.9, 1.9, 1);
		app.root.addChild(halo);
		torches.push({ flame: flame.root, halo, fx, fy: fy + 0.1, fz, phase: rng() * Math.PI * 2 });
	}

	/* ---- particle pool ------------------------------------------------- */
	const particles = [];
	for (let i = 0; i < 72; i++) {
		const e = new Entity(`p${i}`);
		e.addComponent('render', {
			meshInstances: [new MeshInstance(diamondMesh, particleMats.white)], castShadows: false, receiveShadows: false,
		});
		e.enabled = false;
		app.root.addChild(e);
		particles.push({ e, active: false, pos: new Vec3(), vel: new Vec3(), life: 0, maxLife: 1, size: 0.1, grav: -6, spin: 0 });
	}
	function spawnParticle(mat, x, y, z, vx, vy, vz, size, life, grav = -6) {
		const p = particles.find((q) => !q.active);
		if (!p) { return; }
		p.active = true;
		p.pos.set(x, y, z);
		p.vel.set(vx, vy, vz);
		p.life = life; p.maxLife = life; p.size = size; p.grav = grav;
		p.spin = (rng() - 0.5) * 14;
		p.e.setLocalPosition(x, y, z);
		p.e.setLocalScale(size, size, size);
		p.e.enabled = true;
		const mi = p.e.render.meshInstances[0];
		mi.material = mat;
	}
	function spawnBurst(mat, x, y, z, count, opts = {}) {
		const { speed = 2.6, up = 1.6, size = 0.11, life = 0.55, grav = -5.5, spread = 0.16, biasZ = 0 } = opts;
		for (let i = 0; i < count; i++) {
			const a = rng() * Math.PI * 2;
			const v = speed * (0.35 + rng() * 0.75);
			spawnParticle(
				mat,
				x + (rng() - 0.5) * spread * 2, y + (rng() - 0.5) * spread * 2, z + (rng() - 0.5) * 0.12,
				Math.cos(a) * v, up * (0.4 + rng() * 0.9), Math.sin(a) * v * 0.5 + biasZ,
				size * (0.6 + rng() * 0.8), life * (0.6 + rng() * 0.6), grav,
			);
		}
	}
	function updateParticles(dt) {
		for (const p of particles) {
			if (!p.active) { continue; }
			p.life -= dt;
			if (p.life <= 0) { p.active = false; p.e.enabled = false; continue; }
			p.vel.y += p.grav * dt;
			p.pos.x += p.vel.x * dt; p.pos.y += p.vel.y * dt; p.pos.z += p.vel.z * dt;
			const k = p.life / p.maxLife;
			const s = p.size * (0.35 + 0.65 * Math.sin(Math.min(1, k * 1.8) * Math.PI * 0.5));
			p.e.setLocalPosition(p.pos.x, p.pos.y, p.pos.z);
			p.e.setLocalScale(s, s * 1.25, s);
			p.e.setLocalEulerAngles(p.spin * p.life * 57.3, p.spin * p.life * 41, 0);
		}
	}

	/* ---- first-person weapons ------------------------------------------ */
	const shieldMat = createUnlitMaterial({ fog: false });
	const swordMat = createUnlitMaterial({ fog: false });
	const shieldRig = createModel(app, device, 'shield', shieldMat).root;
	const swordRig = createModel(app, device, 'sword', swordMat).root;
	camera.addChild(shieldRig);
	camera.addChild(swordRig);
	// Blade pivot sits at the grip (model origin).
	const SWORD_SCALE = 0.28;
	const SHIELD_SCALE = 0.3;

	/* ---- monster management -------------------------------------------- */
	let actor = null;
	let crownMat = null;

	function clearMonster() {
		if (!actor) { return; }
		actor.root.destroy();
		actor = null;
	}

	function spawnMonster(id, isBoss) {
		clearMonster();
		const cfg = MONSTERS[id];
		const mat = createUnlitMaterial({});
		// A flat additive pass on the same geometry: the telegraph "shine" is
		// painted light added over the monster, so it reads blue/red on any
		// palette. It is invisible (black) while the monster is neutral.
		const glowMat = createUnlitMaterial({ tint: [0, 0, 0], additive: true, fog: true, gamma: false, vertexColors: false });
		const { meshes, crown } = getModelMeshes(device, id);
		const root = new Entity(`monster_${id}`);
		const rig = new Entity('rig');
		root.addChild(rig);
		const parts = {};
		for (const m of meshes) {
			const e = new Entity(m.name);
			e.addComponent('render', {
				meshInstances: [new MeshInstance(m.mesh, mat), new MeshInstance(m.mesh, glowMat)],
				castShadows: false, receiveShadows: false,
			});
			e.setLocalPosition(m.pivot[0], m.pivot[1], m.pivot[2]);
			rig.addChild(e);
			parts[m.name] = e;
		}
		app.root.addChild(root);

		// soft additive halo that carries the blue / red telegraph
		const auraMat = createUnlitMaterial({ tint: [0.2, 0.2, 0.2], additive: true, fog: false });
		const aura = new Entity('aura');
		aura.addComponent('render', {
			meshInstances: [new MeshInstance(glowMesh, auraMat)], castShadows: false, receiveShadows: false,
		});
		aura.setLocalPosition(0, cfg.auraY, 1.15);
		aura.setLocalScale(cfg.auraSize, cfg.auraSize, 1);
		aura.enabled = false;
		rig.addChild(aura);

		// the final monster wears the crown
		if (isBoss) {
			if (!crownMat) { crownMat = createUnlitMaterial({ tint: [1.18, 1.08, 0.94] }); }
			const crownModel = createModel(app, device, 'crown', crownMat);
			if (crown) {
				const [cx, cy, cz, cs] = crown;
				if (cfg.crownOnHead && parts.head) {
					const head = parts.head;
					const hp = head.getLocalPosition();
					head.addChild(crownModel.root);
					crownModel.root.setLocalPosition(cx - hp.x, cy - hp.y, cz - hp.z);
					crownModel.root.setLocalScale(cs, cs, cs);
				} else {
					rig.addChild(crownModel.root);
					crownModel.root.setLocalPosition(cx, cy, cz);
					crownModel.root.setLocalScale(cs, cs, cs);
				}
			}
		}

		actor = {
			id, cfg, isBoss, mat, glowMat, auraMat, aura, root, rig, parts,
			state: 'enter', stateT: 0, blocked: false, hitFlash: 0, time: rng() * 10,
			phase: rng() * Math.PI * 2, lunge: cfg.lunge, scale: cfg.scale,
		};
		actor.root.setLocalPosition(0, 0, -cfg.dist);
		rig.setLocalScale(cfg.scale, cfg.scale, cfg.scale);
	}

	function setMonsterState(state, opts = {}) {
		if (!actor) { return; }
		actor.state = state;
		actor.stateT = 0;
		if (state === 'recover') { actor.blocked = !!opts.blocked; }
	}

	function setGlowTint(mode, amount, hit) {
		if (!actor) { return; }
		let r = 1, g = 1, b = 1;
		let gr = 0, gg = 0, gb = 0;
		if (mode === 'blue') {
			r = 1 - 0.35 * amount; g = 1 - 0.05 * amount; b = 1 + 0.9 * amount;
			gr = 0.07 * amount; gg = 0.28 * amount; gb = 0.85 * amount;
		} else if (mode === 'red') {
			r = 1 + 0.95 * amount; g = 1 - 0.62 * amount; b = 1 - 0.7 * amount;
			gr = 0.5 * amount; gg = 0.03 * amount; gb = 0.02 * amount;
		} else if (mode === 'white') {
			r = g = b = 1 + 0.8 * amount;
			gr = gg = gb = 0.5 * amount;
		}
		r += 1.3 * hit; g += 1.3 * hit; b += 1.4 * hit;
		gr += 0.45 * hit; gg += 0.45 * hit; gb += 0.45 * hit;
		setMaterialTint(actor.mat, r, g, b);
		setMaterialTint(actor.glowMat, gr, gg, gb);
	}

	/* ---- actor animation ----------------------------------------------- */
	function animateActor(dt) {
		if (!actor) { return; }
		const a = actor;
		a.time += dt;
		a.stateT += dt;
		a.hitFlash = Math.max(0, a.hitFlash - dt * 5.2);
		const p = a.stateT;
		const t = a.time;

		let x = 0, y = 0, z = 0;              // rig offset (z+ towards the player)
		let rx = 0, ry = 0, rz = 0;           // rig rotation, degrees
		let sx = 1, sy = 1, sz = 1;
		let headYaw = 0, headPitch = 0, tongue = 0;
		let glowMode = 'none', glow = 0;
		let rootZ = -a.cfg.dist;
		const isMimic = a.id === 'mimic';
		const bob = Math.sin(t * 2.3 + a.phase);

		switch (a.state) {
			case 'enter': {
				const k = clamp01(p / T.enter);
				const e = 1 - Math.pow(1 - k, 2.2);
				rootZ = -a.cfg.dist - (1 - e) * 8.5;
				y = Math.abs(Math.sin(k * Math.PI * 3)) * 0.14 * (1 - k);
				ry = (1 - e) * -16;
				if (isMimic) { headPitch = -6; }
				break;
			}
			case 'idle': {
				y = bob * 0.035;
				rx = Math.sin(t * 1.6 + a.phase) * 2.2;
				ry = Math.sin(t * 1.1 + 0.6) * 2.8;
				headYaw = Math.sin(t * 1.3 + 1.0) * 4;
				headPitch = isMimic ? -7 + Math.sin(t * 2.1) * 2 : Math.sin(t * 1.9) * 1.5;
				break;
			}
			case 'windup': {
				const k = clamp01(p / T.windup);
				const e = easeOut(k);
				z = -0.46 * e;
				rx = -11 * e;
				y = 0.05 * e;
				glowMode = 'blue';
				glow = clamp01(p / 0.09) * (0.8 + 0.2 * Math.sin(t * 34));
				headYaw = Math.sin(t * 24) * 2.4 * e;
				headPitch = isMimic ? -7 - 30 * e : -4 * e;
				break;
			}
			case 'lunge': {
				const k = clamp01(p / T.lunge);
				const e = easeIn(k);
				z = -0.46 + (0.46 + a.lunge) * e;
				rx = -11 + 35 * e;
				sz = 1 + 0.08 * e;
				sy = 1 - 0.05 * e;
				glowMode = 'blue';
				glow = 1;
				headPitch = isMimic ? -37 - 14 * e : 6 * e;
				break;
			}
			case 'recover': {
				const blocked = a.blocked;
				const dur = blocked ? T.recBlocked : T.recover;
				const k = clamp01(p / dur);
				const e = 1 - Math.pow(1 - k, 2.4);
				if (blocked) {
					z = -0.26 * (1 - e);
					rx = -9 * (1 - e);
					x = Math.sin(p * 56) * 0.035 * (1 - k);
					glowMode = 'blue';
					glow = Math.max(0, 1 - p / 0.14);
				} else {
					z = a.lunge * (1 - e);
					rx = 24 * (1 - e);
					glowMode = 'blue';
					glow = Math.max(0, 0.5 - p * 2.2);
				}
				headPitch = isMimic ? -7 : 0;
				break;
			}
			case 'opening': {
				const k = clamp01(p / T.opening);
				const ramp = Math.min(1, p / 0.1) * Math.min(1, (T.opening - p) / 0.1);
				const wob = Math.sin((p / 0.52) * Math.PI * 2);
				headYaw = 32 * wob * ramp;
				ry = 7 * Math.sin((p / 0.52) * Math.PI * 2 + 0.7) * ramp;
				rx = 5 * ramp;
				y = bob * 0.025;
				glowMode = 'red';
				glow = (0.82 + 0.18 * Math.sin(t * 22)) * ramp;
				headPitch = isMimic ? -8 - 30 * (0.5 + 0.5 * wob) * ramp : Math.sin(t * 3.1) * 2;
				tongue = isMimic ? 10 * Math.sin(t * 7) : 0;
				break;
			}
			case 'gap': {
				const k = clamp01(p / T.gap);
				rx = 5 * (1 - k);
				glowMode = 'red';
				glow = 0.5 * (1 - k);
				headPitch = isMimic ? -7 : 0;
				tongue = 0;
				break;
			}
			case 'dying': {
				const k = clamp01(p / T.dying);
				const e = k * k;
				rootZ = -a.cfg.dist - 2.2 * e;
				y = 0.75 * Math.sin(k * Math.PI) * (1 - k * 0.4);
				rx = -70 * e;
				ry = 60 * e;
				const s = 1 - 0.45 * e;
				sx *= s; sy *= s; sz *= s;
				glowMode = 'white';
				glow = Math.max(0, 1 - k * 1.3);
				break;
			}
			default: break;
		}

		// impact shake on hit
		if (a.hitFlash > 0.01) { x += Math.sin(t * 78) * 0.055 * a.hitFlash; }

		a.root.setLocalPosition(0, 0, rootZ);
		a.rig.setLocalPosition(x, y, z);
		a.rig.setLocalEulerAngles(rx, ry, rz);
		a.rig.setLocalScale(sx, sy, sz);
		if (a.parts.head) { a.parts.head.setLocalEulerAngles(headPitch, headYaw, 0); }
		if (a.parts.tongue) { a.parts.tongue.setLocalEulerAngles(tongue, 0, Math.sin(t * 5.3) * 6); }

		setGlowTint(glowMode, glow, a.hitFlash);

		// additive halo
		const auraOn = glow > 0.02;
		a.aura.enabled = auraOn;
		if (auraOn) {
			let ar = 0, ag = 0, ab = 0;
			if (glowMode === 'blue') { ar = 0.25 * glow; ag = 0.62 * glow; ab = 1.6 * glow; }
			else if (glowMode === 'red') { ar = 1.55 * glow; ag = 0.26 * glow; ab = 0.15 * glow; }
			else { ar = ag = ab = 1.0 * glow; }
			setMaterialTint(a.auraMat, ar, ag, ab);
			const w = 1 + 0.06 * Math.sin(t * 21);
			a.aura.setLocalScale(a.cfg.auraSize * w, a.cfg.auraSize * w, 1);
		}
	}

	/* ---- first-person pose --------------------------------------------- */
	const camState = { push: 0, shake: 0, roll: 0 };
	let swordAnim = -1;      // seconds since swing started, -1 = idle
	let shieldAnim = -1;     // seconds since raise started
	let shieldFlash = 0;
	let time = 0;

	const SWORD_ANIM = 0.44;
	const SHIELD_ANIM = 0.26;

	function animateView(dt) {
		const aspect = camera.camera.aspectRatio || 0.6;
		const halfH = Math.tan((CAMERA_FOV * Math.PI) / 360);
		const depth = 1.02;
		const hw = halfH * depth * aspect;     // visible half width at the weapon plane
		const hh = halfH * depth;

		// ---- camera: breathing, knockback, shake
		camState.push = Math.max(0, camState.push - dt);
		camState.shake = Math.max(0, camState.shake - dt * 2.6);
		const pushK = camState.push > 0 ? Math.sin(clamp01(1 - camState.push / 0.62) * Math.PI) : 0;
		const breath = Math.sin(time * 1.7);
		const jitter = Math.sin(time * 83) * 0.014 * camState.shake;
		camera.setLocalPosition(
			jitter,
			CAMERA_HEIGHT + breath * 0.008 + pushK * 0.05 + Math.abs(jitter) * 0.5,
			pushK * 1.05,
		);
		camera.setLocalEulerAngles(
			-3.5 + pushK * 4.5 + Math.sin(time * 1.1) * 0.25,
			-jitter * 60,
			Math.sin(time * 0.9) * 0.35 + jitter * 120,
		);

		// ---- shield (left)
		shieldAnim = shieldAnim >= 0 ? shieldAnim + dt : -1;
		shieldFlash = Math.max(0, shieldFlash - dt * 4.5);
		let sUp = 0;
		if (shieldAnim >= 0) {
			if (shieldAnim >= SHIELD_ANIM) { shieldAnim = -1; }
			else {
				const k = shieldAnim / SHIELD_ANIM;
				sUp = k < 0.35 ? easeOut(k / 0.35) : 1 - smooth((k - 0.35) / 0.65);
			}
		}
		const shieldX = -Math.min(hw - 0.105, 0.52);
		const shieldY = -Math.min(hh * 0.42, 0.3) + breath * 0.006 + sUp * 0.07;
		shieldRig.setLocalPosition(shieldX + sUp * 0.07, shieldY, -depth - sUp * 0.04);
		shieldRig.setLocalEulerAngles(-4 + sUp * 3 + breath * 1.2, 18 - sUp * 28, -8 + sUp * 10 + breath * 0.8);
		const sScale = SHIELD_SCALE * (1 + sUp * 0.07 + shieldFlash * 0.06);
		shieldRig.setLocalScale(sScale, sScale, sScale);
		const sf = 0.65 * shieldFlash;
		setMaterialTint(shieldMat, 1 + sf * 1.1, 1 + sf * 1.5, 1 + sf * 2.6);

		// ---- sword (right)
		swordAnim = swordAnim >= 0 ? swordAnim + dt : -1;
		let ox = 0, oy = 0, oz = 0, srx = 0, sry = 0, srz = 0, flash = 0;
		if (swordAnim >= 0) {
			if (swordAnim >= SWORD_ANIM) { swordAnim = -1; }
			else {
				const sa = swordAnim;
				if (sa < 0.09) {
					const u = sa / 0.09;
					srz = 18 * u; srx = -10 * u; ox = -0.025 * u; oy = 0.035 * u;
				} else if (sa < 0.23) {
					const u = easeOut((sa - 0.09) / 0.14);
					srz = 18 - 86 * u; srx = -10 + 32 * u; sry = -28 * u;
					ox = -0.025 - 0.125 * u; oy = 0.035 - 0.075 * u; oz = -0.1 * u;
					flash = 1 - u * 0.55;
				} else {
					const u = smooth((sa - 0.23) / (SWORD_ANIM - 0.23));
					srz = -68 * (1 - u); srx = 22 * (1 - u); sry = -28 * (1 - u);
					ox = -0.15 * (1 - u); oy = -0.04 * (1 - u); oz = -0.1 * (1 - u);
					flash = 0.45 * (1 - u);
				}
			}
		}
		const swordX = Math.min(hw - 0.085, 0.52);
		const swordY = -Math.min(hh * 0.4, 0.3) + breath * 0.007;
		swordRig.setLocalPosition(swordX + ox * 0.8, swordY + oy * 0.8, -depth + oz - 0.02);
		swordRig.setLocalEulerAngles(10 + srx + breath * 1.4, -22 + sry, -13 + srz + breath * 1.0);
		swordRig.setLocalScale(SWORD_SCALE, SWORD_SCALE, SWORD_SCALE);
		const wf = 0.55 * flash;
		setMaterialTint(swordMat, 1 + wf * 1.2, 1 + wf * 1.25, 1 + wf * 1.4);
	}

	/* ---- torches, embers and glow meshes -------------------------------- */
	let emberClock = 0;
	function animateWorld(dt) {
		time += dt;
		for (const tc of torches) {
			const fl = 1 + 0.16 * Math.sin(time * 13 + tc.phase) + 0.09 * Math.sin(time * 29 + tc.phase * 2.3);
			tc.flame.setLocalScale(fl, fl * (1 + 0.12 * Math.sin(time * 17 + tc.phase * 1.7)), fl);
			tc.flame.setLocalEulerAngles(0, time * 50 + tc.phase * 60, Math.sin(time * 9 + tc.phase) * 4);
			const hs = 1.9 * (0.94 + 0.1 * fl);
			tc.halo.setLocalScale(hs, hs, 1);
		}
		emberClock += dt;
		if (emberClock > 0.16) {
			emberClock = 0;
			const tc = torches[Math.floor(rng() * torches.length)];
			spawnParticle(
				particleMats.orange,
				tc.fx + (rng() - 0.5) * 0.2, tc.fy + 0.2 + rng() * 0.2, tc.fz + 0.1,
				(rng() - 0.5) * 0.35, 0.5 + rng() * 0.5, 0.1,
				0.045 + rng() * 0.035, 1.1 + rng() * 0.9, 0.25,
			);
		}
	}

	/* ---- public API ----------------------------------------------------- */
	const scene = {
		app, camera, device,

		spawnMonster, clearMonster, setMonsterState,
		get actor() { return actor; },

		swordSwing() { swordAnim = 0; },
		shieldRaise() { shieldAnim = 0; },

		/** Shield connected: flash it and throw blue sparks. */
		blockedFx() {
			shieldFlash = 1;
			spawnBurst(particleMats.blue, -0.28, 1.32, -1.35, 12, { speed: 2.4, up: 1.4, size: 0.09, life: 0.5 });
			spawnBurst(particleMats.white, -0.28, 1.36, -1.4, 4, { speed: 1.6, up: 1.0, size: 0.07, life: 0.35 });
		},

		/** Sword connected. `power` = bonus hit (opening and/or block bonus). */
		monsterHit(power, double) {
			if (!actor) { return; }
			actor.hitFlash = 1;
			const mz = -actor.cfg.dist + 0.85 + (actor.state === 'lunge' ? 0.4 : 0);
			const my = 1.15 + actor.cfg.auraY * 0.35;
			spawnBurst(power ? particleMats.gold : particleMats.white, 0, my, mz, double ? 12 : 7, {
				speed: double ? 3.2 : 2.3, up: 1.7, size: 0.105, life: 0.5, biasZ: 1.2,
			});
			if (double) {
				spawnBurst(particleMats.red, 0, my, mz - 0.1, 6, { speed: 2.6, up: 1.2, size: 0.09, life: 0.45 });
			}
			camState.shake = Math.max(camState.shake, double ? 0.9 : 0.55);
		},

		monsterDeath() {
			if (!actor) { return; }
			const mz = -actor.cfg.dist + 0.8;
			const my = actor.cfg.auraY;
			spawnBurst(particleMats.white, 0, my, mz, 12, { speed: 3.4, up: 2.0, size: 0.12, life: 0.65 });
			spawnBurst(particleMats.gold, 0, my + 0.1, mz, 10, { speed: 2.8, up: 2.4, size: 0.1, life: 0.8, grav: -3 });
		},

		/** The player was hit: knocked back plus a red spark burst. */
		playerHit() {
			camState.push = 0.62;
			camState.shake = 1;
			spawnBurst(particleMats.red, 0, 1.5, -1.4, 8, { speed: 2.2, up: 0.8, size: 0.09, life: 0.45 });
		},

		/** Called on the first frame after the player is defeated by the clock. */
		step(dt) {
			animateWorld(dt);
			animateActor(dt);
			animateView(dt);
			updateParticles(dt);
		},
	};

	return scene;
}

