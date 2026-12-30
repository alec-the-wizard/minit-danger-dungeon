/* ==========================================================================
   Model data -> PlayCanvas meshes.

   blender/build_models.py exports every part as a packed, non-indexed triangle
   soup (int16 millimetre positions + RGB bytes per corner, base64). This file
   unpacks it once per part, builds the GPU meshes, and hands back entities.

   Every material in the game is unlit: `useLighting = false` and the mesh's
   vertex colours drive `emissive`. The painted colours are the light -- there
   are no lights and no shadows anywhere in the scene.
   ========================================================================== */
import {
	Entity, Mesh, MeshInstance, StandardMaterial, Color, BLEND_ADDITIVE, CULLFACE_NONE,
} from 'playcanvas';
import { MODELS } from './assets/models.js';

/** Unlit vertex-colour material. `tint` multiplies the painted colours. */
export function createUnlitMaterial({
	tint = [1, 1, 1], additive = false, doubleSided = false, fog = true, gamma = true, opacity = 1,
	vertexColors = true,
} = {}) {
	const m = new StandardMaterial();
	m.useLighting = false;
	m.useSkybox = false;
	m.useFog = fog;
	m.diffuse = new Color(0, 0, 0);
	m.emissive = new Color(tint[0], tint[1], tint[2]);
	m.emissiveVertexColor = vertexColors;
	m.diffuseVertexColor = false;
	m.vertexColorGamma = gamma;
	m.opacity = opacity;
	if (additive) {
		m.blendType = BLEND_ADDITIVE;
		m.depthWrite = false;
	}
	if (doubleSided) {
		m.cull = CULLFACE_NONE;
	}
	m.update();
	return m;
}

/** Set only the tint of a material created by createUnlitMaterial. */
export function setMaterialTint(material, r, g, b) {
	material.emissive.set(r, g, b);
	material.update();
}

function b64ToBytes(b64) {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) { out[i] = bin.charCodeAt(i); }
	return out;
}

const decodedCache = new Map();

function decodePart(part) {
	if (decodedCache.has(part)) { return decodedCache.get(part); }
	const pos = b64ToBytes(part.pos);
	const col = b64ToBytes(part.col);
	const view = new DataView(pos.buffer, pos.byteOffset, pos.byteLength);
	const n = pos.length / 6;
	const positions = new Float32Array(n * 3);
	const normals = new Float32Array(n * 3);
	const colors = new Float32Array(n * 4);
	for (let i = 0; i < n; i++) {
		positions[i * 3] = view.getInt16(i * 6, true) / 1000;
		positions[i * 3 + 1] = view.getInt16(i * 6 + 2, true) / 1000;
		positions[i * 3 + 2] = view.getInt16(i * 6 + 4, true) / 1000;
		colors[i * 4] = col[i * 3] / 255;
		colors[i * 4 + 1] = col[i * 3 + 1] / 255;
		colors[i * 4 + 2] = col[i * 3 + 2] / 255;
		colors[i * 4 + 3] = 1;
	}
	// Flat face normals, one per triangle corner. The unlit shading ignores
	// them, but the engine's vertex format expects a normal stream.
	for (let t = 0; t < n; t += 3) {
		const ax = positions[t * 3], ay = positions[t * 3 + 1], az = positions[t * 3 + 2];
		const bx = positions[t * 3 + 3], by = positions[t * 3 + 4], bz = positions[t * 3 + 5];
		const cx = positions[t * 3 + 6], cy = positions[t * 3 + 7], cz = positions[t * 3 + 8];
		const ux = bx - ax, uy = by - ay, uz = bz - az;
		const vx = cx - ax, vy = cy - ay, vz = cz - az;
		let nx = uy * vz - uz * vy;
		let ny = uz * vx - ux * vz;
		let nz = ux * vy - uy * vx;
		const len = Math.hypot(nx, ny, nz) || 1;
		nx /= len; ny /= len; nz /= len;
		for (let k = 0; k < 3; k++) {
			normals[(t + k) * 3] = nx;
			normals[(t + k) * 3 + 1] = ny;
			normals[(t + k) * 3 + 2] = nz;
		}
	}
	const out = { positions, normals, colors, count: n };
	decodedCache.set(part, out);
	return out;
}

const meshCache = new Map();

/** Build (once) the GPU meshes for a model's parts. */
export function getModelMeshes(device, id) {
	if (meshCache.has(id)) { return meshCache.get(id); }
	const def = MODELS[id];
	if (!def) { throw new Error(`unknown model "${id}"`); }
	const meshes = def.parts.map((part) => {
		const data = decodePart(part);
		const mesh = new Mesh(device);
		mesh.setPositions(data.positions);
		mesh.setNormals(data.normals);
		mesh.setColors(data.colors, 4);
		mesh.update();
		return { name: part.name, pivot: part.pivot || [0, 0, 0], mesh, count: data.count };
	});
	const out = { meshes, crown: def.crown || null };
	meshCache.set(id, out);
	return out;
}

/**
 * Create an entity for a model. Returns { root, parts } where `parts` maps part
 * names to their child entities (each positioned at its part pivot).
 */
export function createModel(app, device, id, material) {
	const { meshes, crown } = getModelMeshes(device, id);
	const root = new Entity(`${id}_root`);
	const parts = {};
	for (const m of meshes) {
		const e = new Entity(m.name);
		e.addComponent('render', {
			meshInstances: [new MeshInstance(m.mesh, material)],
			castShadows: false,
			receiveShadows: false,
		});
		e.setLocalPosition(m.pivot[0], m.pivot[1], m.pivot[2]);
		root.addChild(e);
		parts[m.name] = e;
	}
	return { root, parts, crown };
}
