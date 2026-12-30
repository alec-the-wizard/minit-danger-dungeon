"""
Danger Dungeon -- procedural low-poly model builder for Blender.

Run inside Blender (the MCP add-on's execute_blender_code, or `blender --background --python`):

    runpy.run_path("blender/build_models.py")

What it does
------------
* Builds every model out of low-poly primitives (PS1 / N64 flavoured: chunky
  silhouettes, few segments, faceted icosahedra).
* Paints the geometry with vertex colours -- light shades on top, dark shades
  on the bottom and a gradient in between, plus a per-face normal shade so the
  paint itself reads as lighting. No lights and no shadows are used anywhere;
  the exported colours are rendered unlit in the game.
* Saves `blender/danger-dungeon.blend` with every model in its own collection.
* Writes `src/assets/models.js`, a tiny mesh-data module the game turns into
  PlayCanvas meshes at boot.

Coordinates: Blender is Z-up and models face -Y. The exporter converts to the
game's Y-up space with (x, y, z) -> (x, z, -y), so a model's front faces +Z.
"""
import bpy
import bmesh
import base64
import json
import math
import os
import struct
from mathutils import Matrix, Vector, Euler

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BLEND_DIR = os.path.join(ROOT, "blender")
OUT_JS = os.path.join(ROOT, "src", "assets", "models.js")

# ---------------------------------------------------------------------------
# Palette (sRGB-ish floats, 0..1)
# ---------------------------------------------------------------------------
WHITE = (1.0, 1.0, 1.0)
BLACK = (0.05, 0.05, 0.07)

# ---------------------------------------------------------------------------
# Primitive helpers: every primitive is (verts, tris) in its own local space.
# ---------------------------------------------------------------------------
def _extract(bm, triangulate=True):
    if triangulate:
        bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.verts.ensure_lookup_table()
    bm.verts.index_update()
    verts = [tuple(v.co) for v in bm.verts]
    tris = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    return verts, tris


def prim_cube():
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    return _extract(bm)


def prim_cone(r1, r2, h, seg=6, caps=True):
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm, cap_ends=caps, cap_tris=True, segments=seg,
        radius1=max(r1, 0.001), radius2=max(r2, 0.001), depth=h,
    )
    return _extract(bm)


def prim_ico(r, sub=1):
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=sub, radius=r)
    return _extract(bm)


def prim_uvsphere(r, u=6, v=4):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=u, v_segments=v, radius=r)
    return _extract(bm)


def prim_frustum(bottom, top, h, shear=(0.0, 0.0)):
    """Tapered box centred on Z (z from -h/2 to h/2)."""
    bx, by = bottom
    tx, ty = top
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        if v.co.z > 0:
            v.co.x = v.co.x * tx + shear[0]
            v.co.y = v.co.y * ty + shear[1]
            v.co.z = h * 0.5
        else:
            v.co.x = v.co.x * bx
            v.co.y = v.co.y * by
            v.co.z = -h * 0.5
    return _extract(bm)


def prim_prism(points_xz, y0, y1):
    """Convex polygon in the XZ plane extruded from y0 (front) to y1 (back)."""
    n = len(points_xz)
    cx = sum(p[0] for p in points_xz) / n
    cz = sum(p[1] for p in points_xz) / n
    area = sum(points_xz[i][0] * points_xz[(i + 1) % n][1] - points_xz[(i + 1) % n][0] * points_xz[i][1]
               for i in range(n))
    pts = list(points_xz) if area > 0 else list(reversed(points_xz))
    front = [(p[0], y0, p[1]) for p in pts]
    back = [(p[0], y1, p[1]) for p in pts]
    cf = (cx, y0, cz)
    cb = (cx, y1, cz)
    verts = front + back + [cf, cb]
    fi = lambda i: i
    bi = lambda i: n + i
    CF = 2 * n
    CB = 2 * n + 1
    tris = []
    for i in range(n):
        j = (i + 1) % n
        tris.append((fi(i), fi(j), CF))
        tris.append((bi(i), CB, bi(j)))
        tris.append((fi(i), bi(i), bi(j)))
        tris.append((fi(i), bi(j), fi(j)))
    return verts, tris


def xf(loc=(0, 0, 0), rot=(0, 0, 0)):
    return Matrix.Translation(Vector(loc)) @ Euler(
        (math.radians(rot[0]), math.radians(rot[1]), math.radians(rot[2])), 'XYZ').to_matrix().to_4x4()


def clamp(x, lo=0.0, hi=1.0):
    return lo if x < lo else hi if x > hi else x


def smooth(t):
    t = clamp(t)
    return t * t * (3.0 - 2.0 * t)


# ---------------------------------------------------------------------------
# Vertex paint
# ---------------------------------------------------------------------------
DARK_ADD = (0.012, 0.018, 0.055)     # cool shadow tint at the bottom
LIGHT_ADD = (0.085, 0.075, 0.045)    # warm light tint on top
DARK_MUL = 0.40


def default_paint(piece, p, n, model_bounds):
    c = piece.color
    if piece.flat:
        return c
    z0, z1 = piece.zrange if piece.zrange is not None else model_bounds
    h = clamp((p[2] - z0) / max(z1 - z0, 1e-6))
    if h < 0.5:
        t = smooth(h / 0.5)
        k = DARK_MUL + (1.0 - DARK_MUL) * t
        col = [c[i] * k + (1.0 - t) * DARK_ADD[i] for i in range(3)]
    else:
        t = smooth((h - 0.5) / 0.5)
        col = [c[i] * (1.0 + 0.27 * t) + t * LIGHT_ADD[i] for i in range(3)]
    nz = n[2]
    shade = 0.90 + 0.20 * max(0.0, nz) - 0.24 * max(0.0, -nz)
    shade *= piece.shade
    return (
        clamp(col[0] * shade),
        clamp(col[1] * shade),
        clamp(col[2] * shade),
    )


class Piece:
    __slots__ = ('verts', 'tris', 'color', 'flat', 'zrange', 'shade', 'paint', 'twosided', 'data')

    def __init__(self, verts, tris, color, flat=False, zrange=None, shade=1.0,
                 paint=None, twosided=False, data=None):
        self.verts = verts
        self.tris = tris
        self.color = tuple(color)
        self.flat = flat
        self.zrange = zrange
        self.shade = shade
        self.paint = paint
        self.twosided = twosided
        self.data = data or {}


class Part:
    def __init__(self, name, pivot=(0, 0, 0)):
        self.name = name
        self.pivot = Vector(pivot)
        self.pieces = []

    # -- raw / transformed primitives --------------------------------------
    def add(self, prim, M=None, color=WHITE, **opts):
        verts, tris = prim
        if M is not None:
            verts = [tuple(M @ Vector(v)) for v in verts]
        self.pieces.append(Piece(verts, tris, color, **opts))
        return self

    def box(self, size, loc=(0, 0, 0), rot=(0, 0, 0), color=WHITE, **opts):
        M = xf(loc, rot) @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
        return self.add(prim_cube(), M, color, **opts)

    def frustum(self, bottom, top, h, base=(0, 0, 0), rot=(0, 0, 0), shear=(0, 0), color=WHITE, **opts):
        M = xf((base[0], base[1], base[2] + h * 0.5), rot)
        return self.add(prim_frustum(bottom, top, h, shear), M, color, **opts)

    def cone(self, r1, r2, h, loc=(0, 0, 0), rot=(0, 0, 0), seg=6, color=WHITE, **opts):
        return self.add(prim_cone(r1, r2, h, seg), xf(loc, rot), color, **opts)

    def ico(self, r, loc=(0, 0, 0), scale=(1, 1, 1), rot=(0, 0, 0), sub=1, color=WHITE, **opts):
        M = xf(loc, rot) @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
        return self.add(prim_ico(r, sub), M, color, **opts)

    def uv(self, r, loc=(0, 0, 0), scale=(1, 1, 1), rot=(0, 0, 0), u=6, v=4, color=WHITE, **opts):
        M = xf(loc, rot) @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
        return self.add(prim_uvsphere(r, u, v), M, color, **opts)

    def limb(self, p1, p2, r1, r2, seg=6, color=WHITE, **opts):
        p1 = Vector(p1)
        p2 = Vector(p2)
        d = p2 - p1
        h = d.length
        q = d.to_track_quat('Z', 'Y')
        M = Matrix.Translation((p1 + p2) * 0.5) @ q.to_matrix().to_4x4()
        return self.add(prim_cone(r1, r2, h, seg), M, color, **opts)

    def prism(self, points_xz, y0, y1, color=WHITE, **opts):
        return self.add(prim_prism(points_xz, y0, y1), None, color, **opts)


class Model:
    def __init__(self, name, crown=None, layout=(0, 0, 0)):
        self.name = name
        self.parts = []
        self.crown = crown          # (x, y, z, scale) in Blender coords or None
        self.layout = layout        # offset in the saved .blend only

    def part(self, name, pivot=(0, 0, 0)):
        p = Part(name, pivot)
        self.parts.append(p)
        return p


# ===========================================================================
# MONSTERS
# ===========================================================================
BONE = (0.88, 0.86, 0.78)
BONE_L = (0.95, 0.93, 0.86)
BONE_D = (0.66, 0.64, 0.58)
RUST = (0.52, 0.40, 0.30)
IRON = (0.44, 0.46, 0.52)
EYE_DARK = (0.05, 0.035, 0.07)
EYE_ORANGE = (1.0, 0.52, 0.14)
EYE_CYAN = (0.45, 0.96, 1.0)
EYE_RED = (1.0, 0.22, 0.14)
GOLD = (0.96, 0.73, 0.22)
GOLD_L = (1.0, 0.87, 0.45)


def build_skeleton():
    m = Model('skeleton', crown=(0.0, 0.0, 2.17, 0.95))
    b = m.part('body')
    # feet + legs
    for sx in (-1, 1):
        x = 0.22 * sx
        b.box((0.26, 0.46, 0.11), (x, -0.08, 0.06), color=BONE)
        b.limb((x, 0.0, 0.1), (x, -0.02, 0.62), 0.095, 0.08, 6, BONE)
        b.ico(0.11, (x, -0.02, 0.64), color=BONE_L)
        b.limb((x, -0.02, 0.66), (x, 0.0, 1.06), 0.085, 0.095, 6, BONE)
    # pelvis + belt + tattered loincloth
    b.frustum((0.5, 0.3, ), (0.42, 0.26), 0.2, (0, 0, 1.02), color=BONE_D)
    b.box((0.54, 0.34, 0.09), (0, 0, 1.14), color=(0.38, 0.24, 0.16))
    b.box((0.2, 0.07, 0.16), (0, -0.18, 1.14), color=GOLD)
    b.box((0.36, 0.06, 0.36), (0, -0.16, 0.9), rot=(6, 0, 0), color=(0.48, 0.13, 0.13))
    b.box((0.16, 0.05, 0.28), (0.16, -0.18, 0.84), rot=(4, 0, 6), color=(0.38, 0.1, 0.11))
    b.box((0.16, 0.05, 0.3), (-0.15, -0.18, 0.86), rot=(4, 0, -5), color=(0.42, 0.11, 0.11))
    # spine
    b.limb((0, 0.03, 1.16), (0, 0.03, 1.72), 0.075, 0.07, 6, BONE)
    # rib cage: sternum + three pairs of ribs
    b.box((0.09, 0.08, 0.5), (0, -0.21, 1.46), color=BONE_L)
    for i, z in enumerate((1.31, 1.44, 1.57)):
        w = 0.44 + i * 0.04
        for sx in (-1, 1):
            b.box((w, 0.3, 0.075), (sx * w * 0.42, 0.0, z), rot=(0, 0, sx * 22), color=BONE)
            b.box((0.1, 0.08, 0.08), (sx * w * 0.84, 0.1, z), rot=(0, 0, sx * 48), color=BONE_D)
    # clavicles + shoulders
    b.box((0.86, 0.12, 0.09), (0, 0.0, 1.69), color=BONE_L)
    for sx in (-1, 1):
        b.ico(0.19, (sx * 0.46, 0.0, 1.71), scale=(1.15, 1.0, 0.78), color=RUST)
        b.ico(0.09, (sx * 0.46, 0.0, 1.8), color=IRON)
    # left arm (-x) holding a round shield
    b.limb((-0.47, 0.0, 1.64), (-0.64, -0.14, 1.32), 0.075, 0.065, 6, BONE)
    b.ico(0.095, (-0.65, -0.15, 1.31), color=BONE_L)
    b.limb((-0.65, -0.15, 1.29), (-0.56, -0.34, 1.08), 0.065, 0.06, 6, BONE)
    b.ico(0.1, (-0.55, -0.36, 1.06), color=BONE_L)
    # shield: wood disc + iron rim + boss, angled toward the player
    b.cone(0.36, 0.36, 0.06, (-0.62, -0.45, 1.18), rot=(78, 0, 20), seg=8, color=(0.44, 0.18, 0.14))
    b.cone(0.42, 0.42, 0.035, (-0.62, -0.41, 1.18), rot=(78, 0, 20), seg=8, color=IRON)
    b.ico(0.13, (-0.64, -0.485, 1.17), scale=(1, 0.55, 1), rot=(78, 0, 20), color=(0.8, 0.64, 0.32))
    # right arm (+x) raising a rusty sword
    b.limb((0.47, 0.0, 1.64), (0.68, -0.08, 1.38), 0.075, 0.065, 6, BONE)
    b.ico(0.095, (0.69, -0.09, 1.37), color=BONE_L)
    b.limb((0.69, -0.09, 1.39), (0.62, -0.32, 1.7), 0.065, 0.06, 6, BONE)
    b.ico(0.1, (0.61, -0.34, 1.72), color=BONE_L)
    # sword blade + guard + grip
    b.box((0.11, 0.04, 0.82), (0.65, -0.4, 2.12), rot=(-8, 8, 0), color=(0.8, 0.84, 0.9))
    b.box((0.055, 0.048, 0.7), (0.65, -0.405, 2.1), rot=(-8, 8, 0), color=(0.58, 0.62, 0.7))
    b.box((0.3, 0.08, 0.075), (0.615, -0.37, 1.74), rot=(0, 8, 0), color=RUST)
    b.limb((0.6, -0.355, 1.59), (0.61, -0.365, 1.74), 0.045, 0.04, 6, (0.3, 0.2, 0.14))
    b.ico(0.06, (0.6, -0.355, 1.57), color=IRON)

    h = m.part('head', pivot=(0, 0.0, 1.78))
    h.cone(0.075, 0.07, 0.16, (0, 0.0, 1.82), seg=6, color=BONE_D)
    # cranium, jaw, cheekbones
    h.frustum((0.33, 0.32), (0.41, 0.38), 0.29, (0, 0.0, 1.9), color=BONE)
    h.box((0.15, 0.3, 0.12), (-0.2, -0.02, 2.03), rot=(0, 0, -8), color=BONE)
    h.box((0.15, 0.3, 0.12), (0.2, -0.02, 2.03), rot=(0, 0, 8), color=BONE)
    h.frustum((0.3, 0.27), (0.34, 0.29), 0.13, (0, -0.03, 1.79), color=BONE_D)
    h.box((0.25, 0.05, 0.075), (0, -0.155, 1.9), color=EYE_DARK, flat=True)
    for i in range(4):
        h.box((0.045, 0.045, 0.07), (-0.093 + i * 0.062, -0.185, 1.885), color=BONE_L)
    # brow ridge, eye sockets, glowing pupils, nose
    h.box((0.36, 0.1, 0.055), (0, -0.15, 2.175), color=BONE_L)
    for sx in (-1, 1):
        h.box((0.115, 0.05, 0.12), (sx * 0.105, -0.172, 2.075), color=EYE_DARK, flat=True)
        h.box((0.05, 0.035, 0.055), (sx * 0.105, -0.198, 2.07), color=EYE_ORANGE, flat=True)
    h.add(prim_prism([(-0.045, 2.0), (0.045, 2.0), (0.0, 1.93)], -0.2, -0.16), None, EYE_DARK, flat=True)
    # crack on the forehead
    h.box((0.03, 0.03, 0.11), (0.1, -0.185, 2.24), rot=(0, 18, 0), color=BONE_D)
    return m


def build_rat():
    FUR = (0.56, 0.53, 0.56)
    FUR_D = (0.38, 0.36, 0.41)
    FUR_L = (0.72, 0.67, 0.68)
    PINK = (0.88, 0.55, 0.58)
    PINK_D = (0.7, 0.38, 0.44)
    TOOTH = (0.97, 0.93, 0.8)
    m = Model('rat', crown=(0.0, -0.58, 1.41, 0.82))
    b = m.part('body')
    # torso, haunches, chest
    b.ico(0.64, (0, 0.12, 0.88), scale=(0.95, 1.3, 0.92), sub=2, color=FUR)
    b.ico(0.44, (0, 0.55, 0.78), scale=(1.05, 0.8, 0.92), sub=1, color=FUR_D)
    b.ico(0.45, (0, -0.36, 0.76), scale=(0.95, 0.95, 0.9), sub=1, color=FUR_L)
    for sx in (-1, 1):
        # thighs + feet
        b.ico(0.36, (sx * 0.4, 0.46, 0.66), scale=(0.62, 0.95, 1.0), sub=1, color=FUR)
        b.limb((sx * 0.5, 0.55, 0.4), (sx * 0.52, 0.42, 0.07), 0.13, 0.1, 6, FUR_D)
        b.box((0.26, 0.48, 0.12), (sx * 0.52, 0.3, 0.06), color=PINK_D)
        for k in range(3):
            b.box((0.05, 0.14, 0.06), (sx * 0.52 + (k - 1) * 0.085, 0.03, 0.05), color=TOOTH)
        # front legs + paws
        b.limb((sx * 0.36, -0.42, 0.64), (sx * 0.38, -0.56, 0.08), 0.13, 0.1, 6, FUR)
        b.box((0.24, 0.36, 0.12), (sx * 0.38, -0.66, 0.06), color=PINK_D)
        for k in range(3):
            b.box((0.05, 0.13, 0.06), (sx * 0.38 + (k - 1) * 0.08, -0.87, 0.05), color=TOOTH)
    # tail curling up on the right so it reads from the front
    tail = [(0.1, 0.86, 0.66), (0.34, 1.14, 0.7), (0.62, 1.26, 0.86), (0.82, 1.22, 1.14), (0.88, 1.06, 1.42), (0.82, 0.86, 1.62)]
    radii = [0.11, 0.095, 0.08, 0.065, 0.05, 0.035]
    for i in range(len(tail) - 1):
        b.limb(tail[i], tail[i + 1], radii[i], radii[i + 1], 6, PINK if i % 2 == 0 else PINK_D)
    # back stripe
    b.ico(0.3, (0, 0.08, 1.22), scale=(0.55, 1.35, 0.35), sub=1, color=FUR_D)

    h = m.part('head', pivot=(0, -0.5, 1.05))
    h.ico(0.35, (0, -0.62, 1.1), scale=(1.02, 1.08, 0.94), sub=2, color=FUR)
    # snout pointing forward (-Y)
    h.frustum((0.4, 0.36), (0.2, 0.19), 0.42, (0, -0.66, 0.94), rot=(90, 0, 0), color=FUR)
    h.ico(0.1, (0, -1.11, 1.01), scale=(1.15, 0.8, 0.9), color=PINK)
    # buck teeth
    h.box((0.075, 0.05, 0.19), (-0.065, -1.04, 0.82), rot=(8, 0, 0), color=TOOTH)
    h.box((0.075, 0.05, 0.19), (0.065, -1.04, 0.82), rot=(8, 0, 0), color=TOOTH)
    # cheeks / whiskers
    for sx in (-1, 1):
        h.ico(0.16, (sx * 0.19, -0.82, 0.99), scale=(0.9, 1.0, 0.85), color=FUR_L)
        for k in range(2):
            h.box((0.34, 0.025, 0.025), (sx * 0.34, -0.98, 0.99 + k * 0.055), rot=(0, sx * (8 - k * 14), sx * -12), color=TOOTH)
    # eyes (red, glowing) with angry brows
    for sx in (-1, 1):
        h.ico(0.085, (sx * 0.21, -0.84, 1.24), scale=(1.0, 0.7, 0.9), color=EYE_RED, flat=True)
        h.box((0.2, 0.09, 0.06), (sx * 0.21, -0.84, 1.36), rot=(0, sx * 22, 0), color=FUR_D)
        h.box((0.07, 0.04, 0.07), (sx * 0.21, -0.9, 1.24), color=(0.15, 0.02, 0.02), flat=True)
    # ears: big round discs angled outwards
    for sx in (-1, 1):
        h.ico(0.25, (sx * 0.27, -0.5, 1.52), scale=(0.92, 0.3, 1.05), rot=(0, sx * 14, sx * 28), sub=1, color=FUR_D)
        h.ico(0.17, (sx * 0.27, -0.57, 1.51), scale=(0.9, 0.26, 1.0), rot=(0, sx * 14, sx * 28), sub=1, color=PINK)
    return m


def build_spider():
    BODY = (0.17, 0.16, 0.22)
    BODY_L = (0.27, 0.25, 0.35)
    LEG = (0.17, 0.16, 0.24)
    JOINT = (0.42, 0.36, 0.56)
    MARK = (0.98, 0.28, 0.16)
    m = Model('spider', crown=(0.0, 0.38, 1.56, 0.9))
    b = m.part('body')
    # abdomen + cephalothorax
    b.ico(0.66, (0, 0.4, 1.0), scale=(0.92, 1.05, 0.95), sub=2, color=BODY)
    b.ico(0.42, (0, -0.24, 0.76), scale=(1.0, 1.0, 0.82), sub=1, color=BODY_L)
    b.limb((0, 0.0, 0.8), (0, 0.3, 0.86), 0.19, 0.19, 6, BODY)
    # red hourglass-style markings on the abdomen
    b.box((0.3, 0.22, 0.07), (0, 0.32, 1.57), rot=(14, 0, 0), color=MARK)
    b.box((0.18, 0.18, 0.07), (0, 0.62, 1.44), rot=(38, 0, 0), color=MARK)
    b.box((0.12, 0.16, 0.07), (0, 0.08, 1.55), rot=(-20, 0, 0), color=MARK)
    # 8 legs
    leg_defs = [
        # (y_root, y_knee, y_foot, x_knee, x_foot, z_knee)
        (-0.46, -0.92, -1.14, 0.62, 1.06, 1.14),
        (-0.28, -0.5, -0.62, 0.92, 1.42, 1.3),
        (-0.02, 0.18, 0.36, 1.0, 1.5, 1.34),
        (0.2, 0.74, 1.04, 0.8, 1.26, 1.18),
    ]
    for sx in (-1, 1):
        for (yr, yk, yf, xk, xf, zk) in leg_defs:
            root = (sx * 0.3, yr, 0.74)
            knee = (sx * xk, yk, zk)
            foot = (sx * xf, yf, 0.02)
            b.limb(root, knee, 0.085, 0.06, 5, LEG)
            b.ico(0.085, knee, color=JOINT)
            b.limb(knee, foot, 0.062, 0.03, 5, LEG)
    h = m.part('head', pivot=(0, -0.5, 0.82))
    h.ico(0.29, (0, -0.62, 0.8), scale=(1.12, 0.8, 0.86), sub=1, color=BODY_L)
    # cluster of glowing eyes
    for (ex, ez, er) in [(0.12, 0.92, 0.075), (-0.12, 0.92, 0.075), (0.24, 0.84, 0.055), (-0.24, 0.84, 0.055),
                         (0.08, 0.82, 0.04), (-0.08, 0.82, 0.04)]:
        h.ico(er, (ex, -0.845, ez), scale=(1.0, 0.55, 1.0), color=EYE_RED, flat=True)
        h.ico(er * 0.45, (ex, -0.885, ez), scale=(0.9, 0.4, 0.9), color=(0.12, 0.02, 0.02), flat=True)
    # fangs and pedipalps
    for sx in (-1, 1):
        h.limb((sx * 0.12, -0.78, 0.7), (sx * 0.16, -0.88, 0.4), 0.075, 0.02, 5, (0.86, 0.8, 0.68))
        h.limb((sx * 0.24, -0.72, 0.68), (sx * 0.3, -0.86, 0.56), 0.05, 0.03, 5, LEG)
    h.box((0.16, 0.05, 0.05), (0, -0.86, 0.62), color=(0.3, 0.08, 0.1))
    return m


def build_slime():
    BLUE = (0.2, 0.56, 0.96)
    BLUE_L = (0.55, 0.9, 1.0)
    BLUE_D = (0.08, 0.26, 0.64)
    NAVY = (0.05, 0.07, 0.2)
    m = Model('slime', crown=(0.0, 0.0, 1.37, 1.1))
    b = m.part('body', pivot=(0, 0, 0.7))
    # rounded jelly cube: beveled cube with a soft melt bulge at the bottom
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=(1.3, 1.26, 1.34), verts=bm.verts[:])
    bmesh.ops.bevel(bm, geom=bm.edges[:], offset=0.19, segments=2, profile=0.55, affect='EDGES')
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.verts.ensure_lookup_table()
    verts = []
    for v in bm.verts:
        x, y, z = v.co
        # melt: wider at the bottom, plus a gentle jelly wobble
        k = 1.0 + 0.13 * (1.0 - clamp((z + 0.67) / 1.34))
        x *= k
        y *= k
        if abs(z) < 0.6:
            x += 0.025 * math.sin(z * 9.0 + 1.3)
            y += 0.025 * math.cos(z * 7.0)
        verts.append((x, y, z + 0.72))
    tris = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    from_verts = Piece(verts, tris, BLUE)
    b.pieces.append(from_verts)
    # puddle skirt
    b.cone(0.92, 0.86, 0.12, (0, 0, 0.06), seg=8, color=BLUE_D)
    # swallowed bone + bubbles + shine patches on the front face
    b.box((0.56, 0.07, 0.1), (-0.2, -0.63, 0.62), rot=(0, 34, 0), color=BONE_L)
    for sx in (-1, 1):
        b.ico(0.075, (-0.2 + sx * 0.24 * 0.83, -0.63, 0.62 + sx * 0.24 * 0.56), color=BONE_L)
    for (bx, bz, br) in [(0.3, 0.56, 0.085), (0.42, 0.72, 0.06), (0.18, 0.44, 0.055), (-0.46, 0.42, 0.07)]:
        b.ico(br, (bx, -0.64, bz), scale=(1, 0.3, 1), color=BLUE_L, flat=True)
    # glossy shine patches (flat light cyan)
    b.box((0.2, 0.03, 0.09), (-0.36, -0.625, 1.2), rot=(0, -32, 0), color=BLUE_L, flat=True, shade=0.95)
    b.box((0.1, 0.03, 0.07), (-0.15, -0.625, 1.33), rot=(0, -24, 0), color=BLUE_L, flat=True, shade=0.95)
    # face
    h = m.part('head', pivot=(0, 0, 0.8))
    for sx in (-1, 1):
        h.ico(0.16, (sx * 0.27, -0.625, 1.02), scale=(1.0, 0.62, 1.12), sub=2, color=(0.97, 0.98, 1.0), flat=True)
        h.ico(0.08, (sx * 0.235, -0.72, 1.0), scale=(1.0, 0.5, 1.05), color=NAVY, flat=True)
        h.ico(0.03, (sx * 0.235 - 0.025, -0.765, 1.035), color=WHITE, flat=True)
    h.box((0.36, 0.06, 0.13), (0, -0.665, 0.68), color=NAVY, flat=True)
    h.box((0.14, 0.05, 0.05), (0, -0.67, 0.7), color=(0.55, 0.32, 0.36), flat=True)
    # little fang
    h.add(prim_prism([(-0.1, 0.705), (-0.04, 0.705), (-0.07, 0.62)], -0.7, -0.66), None, (0.95, 0.98, 1.0), flat=True)
    h.add(prim_prism([(0.1, 0.705), (0.04, 0.705), (0.07, 0.62)], -0.7, -0.66), None, (0.95, 0.98, 1.0), flat=True)
    return m


def build_ogre():
    SKIN = (0.36, 0.62, 0.26)
    SKIN_D = (0.24, 0.45, 0.2)
    SKIN_L = (0.62, 0.76, 0.4)
    LEATHER = (0.46, 0.31, 0.17)
    LEATHER_D = (0.3, 0.19, 0.1)
    CLUB = (0.52, 0.36, 0.2)
    IVORY = (0.95, 0.9, 0.76)
    STEEL = (0.6, 0.62, 0.68)
    m = Model('ogre', crown=(0.0, 0.02, 2.82, 1.15))
    b = m.part('body')
    # feet
    for sx in (-1, 1):
        b.box((0.44, 0.64, 0.22), (sx * 0.38, -0.12, 0.11), color=SKIN_D)
        for k in range(3):
            b.box((0.1, 0.14, 0.1), (sx * 0.38 + (k - 1) * 0.135, -0.47, 0.09), color=IVORY)
        # thick legs
        b.limb((sx * 0.36, 0.05, 0.16), (sx * 0.33, 0.03, 0.86), 0.24, 0.2, 6, SKIN)
    # loincloth + belt
    b.frustum((1.22, 0.92), (0.98, 0.74), 0.48, (0, 0.02, 0.72), color=LEATHER)
    b.frustum((0.42, 0.1), (0.3, 0.08), 0.44, (0, -0.46, 0.48), color=LEATHER_D)
    b.box((1.04, 0.8, 0.15), (0, 0.02, 1.16), color=LEATHER_D)
    b.box((0.26, 0.09, 0.22), (0, -0.4, 1.16), color=GOLD)
    b.ico(0.08, (0, -0.45, 1.16), scale=(1, 0.5, 1), color=GOLD_L)
    # torso + belly + back hump
    b.ico(0.74, (0, 0.03, 1.56), scale=(1.02, 0.8, 0.98), sub=2, color=SKIN)
    b.ico(0.52, (0, -0.26, 1.34), scale=(0.98, 0.68, 0.95), sub=1, color=SKIN_L)
    b.ico(0.52, (0, 0.2, 1.92), scale=(1.15, 0.8, 0.62), sub=1, color=SKIN_D)
    b.ico(0.36, (-0.56, 0.02, 1.96), scale=(1.0, 0.95, 0.9), sub=1, color=SKIN)
    b.ico(0.36, (0.56, 0.02, 1.96), scale=(1.0, 0.95, 0.9), sub=1, color=SKIN)
    # tooth necklace
    for i in range(5):
        a = (i - 2) * 0.26
        b.cone(0.055, 0.012, 0.17, (a, -0.52 + abs(a) * 0.1, 1.72), rot=(12, 0, 0), seg=5, color=IVORY)
    b.box((0.7, 0.04, 0.035), (0, -0.5, 1.8), color=LEATHER_D)
    # left arm hanging with a big fist
    b.limb((-0.64, 0.0, 1.86), (-0.9, -0.1, 1.38), 0.25, 0.2, 6, SKIN)
    b.limb((-0.9, -0.1, 1.38), (-0.84, -0.3, 0.92), 0.2, 0.25, 6, SKIN_D)
    b.ico(0.27, (-0.82, -0.36, 0.78), scale=(1.0, 0.95, 0.9), sub=1, color=SKIN_D)
    b.cone(0.24, 0.22, 0.13, (-0.86, -0.27, 0.98), rot=(18, 0, 0), seg=6, color=LEATHER_D)
    # right arm raising the club
    b.limb((0.64, 0.0, 1.86), (0.92, -0.06, 1.56), 0.25, 0.2, 6, SKIN)
    b.limb((0.92, -0.06, 1.56), (0.88, -0.2, 1.86), 0.2, 0.22, 6, SKIN)
    b.ico(0.24, (0.87, -0.22, 1.92), scale=(1.0, 0.95, 0.9), sub=1, color=SKIN_D)
    b.cone(0.23, 0.21, 0.12, (0.9, -0.13, 1.7), rot=(0, 0, 0), seg=6, color=LEATHER_D)
    # club: thick wooden bat leaning over the shoulder
    b.limb((0.72, -0.32, 1.28), (1.02, 0.06, 2.78), 0.1, 0.2, 7, CLUB)
    b.ico(0.22, (1.02, 0.06, 2.8), scale=(1.0, 1.0, 1.1), sub=1, color=CLUB)
    for (dx, dy, dz, rx, rz) in [(0.22, -0.08, 2.84, 0, -78), (-0.2, 0.02, 2.9, 0, 82), (0.04, -0.22, 2.95, 82, 0),
                                 (0.04, 0.24, 2.82, -80, 0), (0.16, -0.16, 2.98, 50, -45)]:
        b.cone(0.06, 0.008, 0.2, (1.02 + dx, 0.06 + dy, dz), rot=(rx, 0, rz), seg=5, color=STEEL)
    b.cone(0.125, 0.115, 0.12, (0.84, -0.19, 2.2), rot=(-22, -16, 0), seg=6, color=LEATHER_D)

    h = m.part('head', pivot=(0, -0.02, 2.12))
    # head + heavy jaw
    h.ico(0.42, (0, 0.0, 2.42), scale=(1.0, 0.92, 1.0), sub=2, color=SKIN)
    h.frustum((0.72, 0.58), (0.6, 0.48), 0.3, (0, -0.14, 2.2), color=SKIN_L)
    # brow, eyes, nose
    h.box((0.66, 0.18, 0.12), (0, -0.32, 2.53), rot=(-12, 0, 0), color=SKIN_D)
    for sx in (-1, 1):
        h.box((0.17, 0.06, 0.11), (sx * 0.17, -0.37, 2.43), color=EYE_DARK, flat=True)
        h.ico(0.065, (sx * 0.17, -0.405, 2.43), scale=(1.0, 0.5, 0.8), color=(1.0, 0.78, 0.16), flat=True)
        h.box((0.07, 0.04, 0.07), (sx * 0.17, -0.435, 2.43), color=(0.25, 0.1, 0.02), flat=True)
        # ears
        h.ico(0.12, (sx * 0.43, 0.02, 2.42), scale=(0.5, 0.9, 1.15), color=SKIN_D)
        # tusks from the lower jaw
        h.limb((sx * 0.22, -0.42, 2.2), (sx * 0.27, -0.5, 2.48), 0.07, 0.015, 5, IVORY)
    h.ico(0.13, (0, -0.42, 2.35), scale=(1.0, 0.85, 0.75), color=SKIN_D)
    h.box((0.4, 0.06, 0.085), (0, -0.43, 2.23), color=(0.14, 0.05, 0.06), flat=True)
    for i in range(4):
        h.box((0.055, 0.05, 0.07), (-0.1 + i * 0.066, -0.445, 2.27), color=IVORY)
    # top knot
    h.cone(0.1, 0.03, 0.24, (0, 0.06, 2.88), rot=(-12, 0, 0), seg=5, color=LEATHER_D)
    h.ico(0.075, (0, 0.02, 2.83), color=GOLD)
    return m


def build_wizard():
    ROBE = (0.45, 0.22, 0.72)
    ROBE_D = (0.28, 0.13, 0.47)
    ROBE_L = (0.72, 0.56, 0.95)
    CYAN = (0.45, 0.96, 1.0)
    STAFF = (0.36, 0.24, 0.15)
    DARK = (0.07, 0.04, 0.12)
    m = Model('wizard', crown=(0.0, 0.0, 2.58, 0.95))
    b = m.part('body')
    # robe skirt + hem + torso + sash + mantle
    b.frustum((1.1, 0.92), (0.66, 0.54), 0.98, (0, 0, 0.04), color=ROBE)
    b.frustum((1.16, 0.98), (1.06, 0.88), 0.14, (0, 0, 0.02), color=GOLD)
    b.frustum((0.66, 0.54), (0.74, 0.52), 0.62, (0, 0, 1.0), color=ROBE)
    b.box((0.17, 0.06, 0.86), (0, -0.26, 1.3), rot=(-3, 0, 0), color=GOLD)
    b.box((0.7, 0.58, 0.1), (0, 0, 1.04), color=ROBE_D)
    b.ico(0.085, (0, -0.3, 1.04), scale=(1.1, 0.55, 1.0), color=GOLD_L)
    b.frustum((1.02, 0.7), (0.64, 0.46), 0.3, (0, 0, 1.6), color=ROBE_D)
    b.frustum((1.05, 0.72), (1.02, 0.69), 0.07, (0, 0, 1.6), color=GOLD)
    # sleeves + bony hands
    b.limb((-0.38, 0.0, 1.66), (-0.64, -0.24, 1.36), 0.16, 0.25, 6, ROBE_D)
    b.cone(0.26, 0.24, 0.07, (-0.67, -0.27, 1.32), rot=(48, 0, -26), seg=6, color=GOLD)
    b.ico(0.11, (-0.72, -0.32, 1.2), scale=(0.9, 0.85, 1.1), color=BONE)
    for k in range(3):
        b.limb((-0.72 + (k - 1) * 0.05, -0.34, 1.16), (-0.76 + (k - 1) * 0.08, -0.42, 1.02), 0.035, 0.02, 4, BONE)
    b.ico(0.085, (-0.79, -0.45, 0.96), color=CYAN, flat=True)
    b.ico(0.05, (-0.86, -0.47, 0.9), color=CYAN, flat=True)
    b.limb((0.38, 0.0, 1.66), (0.6, -0.2, 1.46), 0.16, 0.24, 6, ROBE_D)
    b.cone(0.25, 0.23, 0.07, (0.62, -0.22, 1.43), rot=(40, 0, 20), seg=6, color=GOLD)
    b.ico(0.11, (0.66, -0.29, 1.38), scale=(0.9, 0.9, 1.0), color=BONE)
    # staff with a glowing orb
    b.limb((0.68, -0.34, 0.0), (0.74, -0.36, 2.58), 0.06, 0.045, 6, STAFF)
    b.ico(0.15, (0.74, -0.365, 2.56), scale=(1.1, 1.0, 0.7), sub=1, color=STAFF)
    b.cone(0.155, 0.1, 0.1, (0.74, -0.365, 2.63), seg=6, color=GOLD)
    b.ico(0.2, (0.74, -0.365, 2.81), sub=2, color=CYAN, flat=True)
    b.ico(0.09, (0.7, -0.42, 2.9), color=(0.85, 1.0, 1.0), flat=True)
    for a in (30, 150, 270):
        ang = math.radians(a)
        px = 0.74 + 0.17 * math.cos(ang)
        py = -0.365 + 0.17 * math.sin(ang)
        b.limb((px, py, 2.62), (px + 0.05 * math.cos(ang), py + 0.05 * math.sin(ang), 2.86), 0.04, 0.012, 5, STAFF)
    # orbiting crystal + flask on the belt
    b.ico(0.075, (-0.4, -0.28, 1.5), scale=(0.8, 0.8, 1.5), rot=(0, 28, 0), color=CYAN, flat=True)
    b.ico(0.075, (0.42, -0.26, 1.86), scale=(0.8, 0.8, 1.5), rot=(0, -32, 0), color=CYAN, flat=True)

    h = m.part('head', pivot=(0, 0.0, 1.92))
    # hood + flopped tip
    h.ico(0.38, (0, 0.03, 2.2), scale=(1.0, 0.95, 1.12), sub=2, color=ROBE_D)
    h.cone(0.21, 0.025, 0.46, (0, 0.2, 2.66), rot=(-32, 0, 0), seg=6, color=ROBE_D)
    # hood opening (dark) and skull inside
    h.ico(0.27, (0, -0.22, 2.16), scale=(1.0, 0.28, 1.1), color=DARK, flat=True)
    h.ico(0.16, (0, -0.27, 2.22), scale=(1.0, 0.85, 1.02), sub=2, color=BONE)
    h.box((0.21, 0.14, 0.12), (0, -0.3, 2.03), color=BONE)
    for sx in (-1, 1):
        h.box((0.08, 0.04, 0.085), (sx * 0.07, -0.39, 2.2), color=DARK, flat=True)
        h.box((0.036, 0.035, 0.045), (sx * 0.07, -0.412, 2.2), color=CYAN, flat=True)
    h.box((0.05, 0.04, 0.06), (0, -0.4, 2.11), color=DARK, flat=True)
    for i in range(3):
        h.box((0.04, 0.04, 0.055), (-0.055 + i * 0.055, -0.39, 2.0), color=BONE_L)
    # gold trim around the hood opening
    h.box((0.56, 0.09, 0.08), (0, -0.2, 2.42), rot=(18, 0, 0), color=GOLD)
    return m


def build_mimic():
    WOOD = (0.55, 0.34, 0.17)
    WOOD_D = (0.36, 0.21, 0.1)
    WOOD_L = (0.68, 0.46, 0.24)
    MOUTH = (0.6, 0.14, 0.17)
    THROAT = (0.14, 0.04, 0.07)
    TOOTH = (0.98, 0.9, 0.62)
    TONGUE = (0.86, 0.3, 0.36)
    EYE = (1.0, 0.85, 0.22)
    m = Model('mimic', crown=(0.0, 0.02, 1.36, 0.95))
    b = m.part('body')
    # chest box with a slight taper + planks
    b.frustum((1.26, 0.94), (1.38, 1.0), 0.84, (0, 0, 0.06), color=WOOD)
    for x in (-0.42, 0.0, 0.42):
        b.box((0.05, 0.035, 0.7), (x, -0.475, 0.47), color=WOOD_D)
    b.box((0.06, 0.035, 0.76), (-0.63, -0.46, 0.46), rot=(0, 0, 0), color=WOOD_L)
    b.box((0.06, 0.035, 0.76), (0.63, -0.46, 0.46), color=WOOD_L)
    # gold trims: corner bands, rims, feet
    for sx in (-1, 1):
        b.box((0.15, 0.98, 0.88), (sx * 0.64, 0.0, 0.48), color=GOLD)
        for sy in (-1, 1):
            b.box((0.2, 0.2, 0.1), (sx * 0.46, sy * 0.32, 0.05), color=GOLD)
    b.box((1.46, 1.06, 0.12), (0, 0, 0.87), color=GOLD)
    b.box((1.44, 1.04, 0.1), (0, 0, 0.09), color=GOLD)
    # lock plate + keyhole
    b.box((0.3, 0.09, 0.32), (0, -0.5, 0.62), color=GOLD)
    b.box((0.09, 0.04, 0.15), (0, -0.55, 0.63), color=THROAT, flat=True)
    b.ico(0.055, (0, -0.553, 0.68), scale=(1, 0.5, 1), color=THROAT, flat=True)
    # dark mouth rim + gold coins + lower teeth
    b.box((1.14, 0.8, 0.08), (0, 0.0, 0.93), color=THROAT, flat=True)
    for (cx, cy, cz, cr) in [(0.28, -0.2, 0.98, 0.075), (0.38, -0.06, 1.0, 0.07), (0.2, -0.26, 1.0, 0.055),
                             (-0.34, 0.14, 0.98, 0.07), (-0.24, 0.24, 1.0, 0.06), (-0.4, 0.02, 0.99, 0.055),
                             (0.44, 0.18, 0.98, 0.06)]:
        b.cone(cr, cr * 0.9, 0.045, (cx, cy, cz), seg=6, color=GOLD_L)
    # lower teeth along the front rim
    for (tx, th) in [(-0.46, 0.13), (-0.28, 0.12), (-0.1, 0.13), (0.1, 0.13), (0.28, 0.12), (0.46, 0.13)]:
        b.cone(0.06, 0.005, th, (tx, -0.47, 0.93 + th * 0.45), seg=4, color=TOOTH)
    for sx in (-1, 1):
        b.cone(0.085, 0.005, 0.22, (sx * 0.37, -0.5, 1.02), rot=(0, sx * 8, 0), seg=4, color=TOOTH)
    # side rim teeth
    for sx in (-1, 1):
        for ty in (-0.2, 0.06):
            b.cone(0.055, 0.005, 0.13, (sx * 0.58, ty, 0.93 + 0.05), seg=4, color=TOOTH)

    # tongue (own part so it can wiggle)
    t = m.part('tongue', pivot=(0, -0.4, 0.92))
    t.limb((0, -0.24, 0.9), (0, -0.62, 0.8), 0.16, 0.15, 6, TONGUE)
    t.limb((0, -0.62, 0.8), (0, -0.86, 0.6), 0.15, 0.12, 6, TONGUE)
    t.limb((0, -0.86, 0.6), (0, -0.98, 0.36), 0.12, 0.09, 6, TONGUE)
    t.ico(0.13, (0, -1.0, 0.3), scale=(1.25, 1.1, 0.45), color=TONGUE)
    t.box((0.05, 0.3, 0.03), (0, -0.86, 0.7), rot=(-38, 0, 0), color=(0.66, 0.2, 0.26))

    # lid (head part) hinged at the back top edge
    h = m.part('head', pivot=(0, 0.5, 0.9))
    h.cone(0.5, 0.5, 1.4, (0, 0.02, 0.88), rot=(0, 90, 0), seg=10, color=WOOD)
    for x in (-0.6, 0.0, 0.6):
        h.cone(0.53, 0.53, 0.11, (x, 0.02, 0.88), rot=(0, 90, 0), seg=10, color=GOLD)
    h.box((0.22, 0.5, 0.1), (0, 0.0, 1.38), color=GOLD)
    # lid teeth (point down when shut)
    for x in (-0.46, -0.28, -0.1, 0.1, 0.28, 0.46):
        h.cone(0.06, 0.005, 0.14, (x, -0.4, 0.88), rot=(180, 0, 0), seg=4, color=TOOTH)
    for sx in (-1, 1):
        h.cone(0.085, 0.005, 0.24, (sx * 0.37, -0.36, 0.84), rot=(180, 0, 0), seg=4, color=TOOTH)
        # eyes on the lid front
        h.ico(0.115, (sx * 0.3, -0.42, 1.18), scale=(1.0, 0.55, 0.9), rot=(-24, 0, 0), color=EYE, flat=True)
        h.box((0.045, 0.05, 0.17), (sx * 0.3, -0.5, 1.18), rot=(-12, 0, 0), color=THROAT, flat=True)
        h.box((0.24, 0.1, 0.07), (sx * 0.3, -0.42, 1.3), rot=(-18, 0, sx * -18), color=WOOD_D)
    return m


# ===========================================================================
# PLAYER VIEWMODELS + CROWN + PROPS
# ===========================================================================
def build_shield():
    # Seen from behind: the player looks at the back plate, cross brace and grip.
    # The blue face and emblem sit on the far side (+Y), pointing at the monsters.
    m = Model('shield', layout=(0, -7.0, 0))
    p = m.part('shield')
    outline = [(-0.25, 0.06), (-0.17, -0.2), (0.0, -0.38), (0.17, -0.2), (0.25, 0.06), (0.24, 0.31), (-0.24, 0.31)]
    rim = [(x * 1.14, z * 1.13) for x, z in outline]
    zr = (-0.43, 0.35)
    # gold rim wrapping the whole edge
    p.prism(rim, -0.055, 0.05, color=(0.95, 0.72, 0.22), zrange=zr)
    # front face (away from the player): blue with white cross emblem and boss
    p.prism(outline, 0.02, 0.075, color=(0.16, 0.42, 0.92), zrange=zr)
    p.box((0.12, 0.03, 0.44), (0, 0.09, 0.02), color=(0.93, 0.96, 1.0), zrange=zr)
    p.box((0.32, 0.03, 0.095), (0, 0.09, 0.08), color=(0.93, 0.96, 1.0), zrange=zr)
    p.ico(0.08, (0, 0.105, 0.08), scale=(1.0, 0.6, 1.0), color=GOLD)
    # back plate (what the player sees): simpler, slightly darker blue
    back = [(x * 0.9, z * 0.9 + 0.005) for x, z in outline]
    p.prism(back, -0.085, -0.045, color=(0.24, 0.36, 0.62), zrange=zr)
    # horizontal iron brace + mounts
    p.box((0.34, 0.035, 0.075), (0, -0.098, 0.05), color=(0.34, 0.37, 0.45), zrange=zr)
    for sx in (-1, 1):
        p.box((0.055, 0.065, 0.075), (sx * 0.115, -0.11, 0.05), color=(0.3, 0.33, 0.4), zrange=zr)
        p.ico(0.03, (sx * 0.158, -0.105, 0.05), scale=(1, 0.55, 1), color=GOLD_L)
    # leather-wrapped grip: the place to hold it
    p.limb((-0.12, -0.155, 0.05), (0.12, -0.155, 0.05), 0.038, 0.038, 6, (0.48, 0.3, 0.17))
    for x in (-0.065, 0.0, 0.065):
        p.limb((x - 0.008, -0.155, 0.05), (x + 0.008, -0.155, 0.05), 0.044, 0.044, 6, (0.3, 0.19, 0.11))
    # lower arm strap
    p.box((0.3, 0.035, 0.07), (0, -0.098, -0.14), color=(0.42, 0.26, 0.15), zrange=zr)
    p.box((0.07, 0.05, 0.05), (-0.13, -0.11, -0.14), color=(0.3, 0.33, 0.4), zrange=zr)
    p.box((0.07, 0.05, 0.05), (0.13, -0.11, -0.14), color=(0.3, 0.33, 0.4), zrange=zr)
    # small rivets on the rim edge
    for (rx, rz) in [(-0.245, 0.34), (0.245, 0.34), (-0.27, 0.02), (0.27, 0.02), (0.0, -0.42)]:
        p.ico(0.028, (rx, -0.062, rz), scale=(1, 0.55, 1), color=(0.96, 0.8, 0.36))
    return m


def build_sword():
    m = Model('sword', layout=(1.1, -7.0, 0))
    p = m.part('sword')
    STEEL = (0.78, 0.84, 0.92)
    STEEL_D = (0.5, 0.56, 0.68)
    # blade: main + tip, raised fuller
    p.frustum((0.13, 0.04), (0.1, 0.032), 0.74, (0, 0, 0.18), color=STEEL)
    p.frustum((0.1, 0.032), (0.012, 0.012), 0.2, (0, 0, 0.92), color=STEEL)
    p.box((0.034, 0.05, 0.62), (0, 0, 0.54), color=STEEL_D)
    # crossguard with flared ends
    p.box((0.36, 0.085, 0.085), (0, 0, 0.15), color=GOLD)
    for sx in (-1, 1):
        p.ico(0.062, (sx * 0.19, 0, 0.17), scale=(1.0, 0.9, 1.1), color=GOLD)
    # grip + wrap rings + pommel with a red gem
    p.limb((0, 0, -0.16), (0, 0, 0.1), 0.052, 0.048, 6, (0.42, 0.25, 0.14))
    p.cone(0.062, 0.062, 0.03, (0, 0, 0.02), seg=6, color=GOLD)
    p.cone(0.06, 0.06, 0.03, (0, 0, -0.09), seg=6, color=GOLD)
    p.ico(0.085, (0, 0, -0.2), scale=(1.05, 0.95, 0.95), color=GOLD)
    p.ico(0.045, (0, -0.075, -0.2), scale=(1, 0.7, 1), color=(0.9, 0.16, 0.2), flat=True)
    return m


def build_crown():
    m = Model('crown', layout=(2.2, -7.0, 0))
    p = m.part('crown')
    p.cone(0.3, 0.355, 0.2, (0, 0, 0.1), seg=8, color=GOLD)
    p.cone(0.365, 0.365, 0.06, (0, 0, 0.03), seg=8, color=(0.85, 0.6, 0.15))
    for i in range(6):
        ang = math.radians(i * 60 + 30)
        x = 0.31 * math.cos(ang)
        y = 0.31 * math.sin(ang)
        p.cone(0.09, 0.06, 0.1, (x, y, 0.22), seg=5, color=GOLD)
        p.cone(0.075, 0.006, 0.22, (x * 1.03, y * 1.03, 0.36), seg=4, color=GOLD)
        p.ico(0.042, (x * 1.07, y * 1.07, 0.48), color=GOLD_L)
    # gems on the band
    for (ang, col) in [(270, (0.92, 0.14, 0.2)), (330, (0.2, 0.55, 1.0)), (210, (0.3, 0.9, 0.5))]:
        a = math.radians(ang)
        p.ico(0.058, (0.335 * math.cos(a), 0.335 * math.sin(a), 0.11), scale=(1, 1, 1.15),
              color=col, flat=True)
    return m


def build_torch():
    m = Model('torch', layout=(3.4, -7.0, 0))
    p = m.part('torch')
    # origin = wall mount point (x = wall surface, -Y = towards corridor centre is +X? we rotate in game)
    # Built pointing up, handle along Z, mounted via an iron bracket at the origin.
    p.box((0.16, 0.22, 0.1), (0, 0, 0), color=(0.22, 0.23, 0.28))
    p.limb((0, -0.12, 0.0), (0, -0.28, 0.28), 0.045, 0.05, 5, (0.24, 0.24, 0.3))
    p.limb((0, -0.28, 0.1), (0, -0.42, 0.62), 0.06, 0.085, 6, (0.34, 0.23, 0.14))
    p.cone(0.13, 0.085, 0.16, (0, -0.42, 0.66), seg=6, color=(0.24, 0.22, 0.26))
    return m


def build_torch_flame():
    m = Model('flame', layout=(3.4, -8.2, 0))
    p = m.part('flame')
    p.cone(0.13, 0.0, 0.4, (0, 0, 0.2), seg=5, color=(1.0, 0.55, 0.12), flat=True)
    p.cone(0.09, 0.0, 0.34, (0.04, -0.02, 0.22), rot=(0, 14, 0), seg=5, color=(1.0, 0.82, 0.25), flat=True)
    p.cone(0.055, 0.0, 0.24, (-0.05, -0.03, 0.16), rot=(0, -16, 0), seg=5, color=(1.0, 0.95, 0.6), flat=True)
    return m


def build_barrel():
    m = Model('barrel', layout=(4.2, -7.0, 0))
    p = m.part('barrel')
    WOOD = (0.46, 0.3, 0.17)
    p.cone(0.33, 0.38, 0.42, (0, 0, 0.21), seg=8, color=WOOD)
    p.cone(0.38, 0.33, 0.42, (0, 0, 0.63), seg=8, color=WOOD)
    p.cone(0.39, 0.39, 0.05, (0, 0, 0.14), seg=8, color=(0.26, 0.27, 0.33))
    p.cone(0.41, 0.41, 0.055, (0, 0, 0.42), seg=8, color=(0.26, 0.27, 0.33))
    p.cone(0.4, 0.4, 0.05, (0, 0, 0.7), seg=8, color=(0.26, 0.27, 0.33))
    p.cone(0.31, 0.31, 0.04, (0, 0, 0.85), seg=8, color=(0.32, 0.2, 0.11))
    return m


def build_crate():
    m = Model('crate', layout=(5.1, -7.0, 0))
    p = m.part('crate')
    WOOD = (0.5, 0.33, 0.18)
    WOOD_D = (0.34, 0.21, 0.11)
    p.box((0.72, 0.72, 0.72), (0, 0, 0.36), color=WOOD)
    for (sx, sy) in [(-1, -1), (1, -1), (1, 1), (-1, 1)]:
        p.box((0.1, 0.1, 0.76), (sx * 0.34, sy * 0.34, 0.36), color=WOOD_D)
    p.box((0.78, 0.12, 0.12), (0, -0.36, 0.62), color=WOOD_D)
    p.box((0.78, 0.12, 0.12), (0, -0.36, 0.1), color=WOOD_D)
    p.box((0.14, 0.06, 0.14), (0, -0.375, 0.36), color=(0.3, 0.31, 0.38))
    return m


def build_banner():
    m = Model('banner', layout=(6.0, -7.0, 0))
    p = m.part('banner')
    CLOTH = (0.5, 0.12, 0.16)
    CLOTH_D = (0.36, 0.08, 0.12)
    # hanging cloth with a swallowtail bottom, double sided, front faces -Y
    p.prism([(-0.36, 2.5), (0.36, 2.5), (0.36, 0.5), (0.0, 0.72), (-0.36, 0.5)], -0.02, 0.02, color=CLOTH, twosided=True, zrange=(0.5, 2.5))
    p.box((0.92, 0.07, 0.07), (0, 0, 2.52), color=(0.26, 0.18, 0.12), zrange=(2.4, 2.6))
    p.box((0.12, 0.06, 0.12), (0, -0.04, 2.52), color=GOLD)
    # gold emblem: diamond + sword stripe
    p.ico(0.2, (0, -0.045, 1.65), scale=(1.0, 0.16, 1.3), color=GOLD, zrange=(1.2, 2.1))
    p.box((0.07, 0.04, 0.5), (0, -0.075, 1.65), color=CLOTH_D, twosided=True, zrange=(1.2, 2.1))
    p.box((0.28, 0.04, 0.07), (0, -0.075, 1.72), color=CLOTH_D, twosided=True, zrange=(1.2, 2.1))
    return m


def build_bones():
    m = Model('bones', layout=(6.9, -7.0, 0))
    p = m.part('bones')
    p.ico(0.17, (0, 0.0, 0.16), scale=(1.0, 1.12, 0.92), sub=1, color=BONE)
    p.box((0.2, 0.2, 0.1), (0, -0.06, 0.08), color=BONE)
    for sx in (-1, 1):
        p.box((0.06, 0.05, 0.07), (sx * 0.065, -0.165, 0.15), color=EYE_DARK, flat=True)
    p.box((0.05, 0.05, 0.07), (0.0, -0.175, 0.06), color=BONE_D)
    p.limb((0.28, -0.1, 0.05), (0.72, 0.16, 0.06), 0.05, 0.045, 5, BONE)
    p.ico(0.07, (0.75, 0.18, 0.06), color=BONE_L)
    p.ico(0.07, (0.68, 0.22, 0.07), color=BONE_L)
    p.limb((-0.3, -0.2, 0.05), (-0.7, 0.08, 0.07), 0.045, 0.04, 5, BONE_D)
    p.ico(0.06, (-0.74, 0.08, 0.07), color=BONE)
    p.limb((0.1, 0.24, 0.05), (0.36, 0.42, 0.06), 0.045, 0.04, 5, BONE)
    return m


# ===========================================================================
# CORRIDOR (world-space, built with d = distance from the camera along +Y)
# ===========================================================================
HW = 1.55          # corridor half-width
CH = 4.15          # corridor height
D_FAR = 19.3       # far wall distance
D_NEAR = -3.2      # behind the camera
TORCHES = [(-1, 2.5), (1, 6.3), (-1, 10.1), (1, 13.9), (-1, 16.9)]
TORCH_Z = 2.45


def h01(*args):
    x = 0.0
    for i, a in enumerate(args):
        x += (a + 1.2345) * (12.9898 + i * 78.233)
    s = math.sin(x) * 43758.5453
    return s - math.floor(s)


def torch_glow(x, d, z, wall_side=None):
    g = 0.0
    for (side, dt) in TORCHES + [(-1, D_FAR - 0.45), (1, D_FAR - 0.45)]:
        xt = side * (HW - 0.28)
        dx = (x - xt) / 1.25
        dd = (d - dt) / 1.75
        dz = (z - TORCH_Z) / 1.7
        w = math.exp(-(dx * dx + dd * dd + dz * dz))
        if wall_side is not None and side != wall_side:
            w *= 0.35
        g += w
    # cool moonlit ambient from the far end door
    g += 0.12 * math.exp(-((d - D_FAR) / 4.0) ** 2)
    return clamp(g)


def paint_stone(base, glow_col=(1.0, 0.56, 0.2), glow_mul=0.62, extra=None):
    def fn(p, n):
        x, y, z = p
        g = torch_glow(x, y, z)
        col = [base[i] for i in range(3)]
        # generic height response so every block gets a top-lit gradient feel
        nz = n[2]
        shade = 0.86 + 0.22 * max(0.0, nz) - 0.2 * max(0.0, -nz)
        # top of corridor slightly darker, bottom mossy
        shade *= 0.9 + 0.1 * (1.0 - clamp(z / CH))
        out = []
        for i in range(3):
            c = col[i] * shade
            c += glow_col[i] * g * glow_mul * (0.75 + 0.25 * max(0.0, -n[1]) + 0.25 * abs(n[0]))
            out.append(clamp(c))
        return tuple(out)
    return fn


def build_corridor_floor():
    m = Model('corridor_floor', layout=(0, 14.0, 0))
    p = m.part('floor')
    # dark grout base slab under the tiles
    p.box(((HW + 0.05) * 2, D_FAR - D_NEAR, 0.06), (0, (D_FAR + D_NEAR) / 2, -0.045), color=(0.16, 0.17, 0.23),
          zrange=(-0.1, 0.05))
    cols = 4
    rows = 16
    tile_d = (D_FAR - D_NEAR) / rows
    tile_w = (HW * 2) / cols
    for r in range(rows):
        for c in range(cols):
            if h01(r, c, 3.1) < 0.045:
                continue   # missing tile
            cx = -HW + (c + 0.5) * tile_w
            cd = D_NEAR + (r + 0.5) * tile_d
            v = h01(r, c) * 0.24 + 0.88
            base = (0.27 * v, 0.28 * v, 0.35 * v)
            if h01(r, c, 9.7) < 0.13:
                base = (base[0] * 0.9, base[1] * 0.97, base[2] * 0.82)  # mossy tile
            zr = (-0.15, 0.25)

            def tile_paint(pt, n, base=base, zr=zr):
                x, d, z = pt
                g = torch_glow(x, d, z)
                col = []
                for i in range(3):
                    c0 = base[i] + (1.0, 0.58, 0.22)[i] * g * 0.46
                    col.append(clamp(c0))
                return tuple(col)

            p.box((tile_w - 0.05, tile_d - 0.05, 0.06), (cx, cd, -0.03), paint=tile_paint)
    return m


def build_corridor_wall(side):
    name = 'corridor_wall_left' if side < 0 else 'corridor_wall_right'
    m = Model(name, layout=(side * 3.4, 14.0, 0) if False else (0, 0, 0))
    p = m.part('wall')
    x_inner = side * HW
    # dark backing slab
    p.box((0.3, D_FAR - D_NEAR, CH), (side * (HW + 0.24), (D_FAR + D_NEAR) / 2, CH / 2),
          color=(0.12, 0.13, 0.19), zrange=(-0.2, 0.6))
    # bricks
    rows = 5
    row_h = (CH - 0.25) / rows
    brick_len = 1.55
    cols = int((D_FAR - D_NEAR) / brick_len)
    xb = side * (HW + 0.02)

    def brick_paint(pt, n, base=None, glow_w=1.0):
        x, y, z = pt
        g = torch_glow(x, y, z, wall_side=side)
        out = []
        for i in range(3):
            c0 = base[i] * glow_w
            c0 += (1.0, 0.55, 0.2)[i] * g * 0.78
            out.append(clamp(c0))
        nz = n[2]
        sh = 0.88 + 0.2 * max(0.0, nz) - 0.22 * max(0.0, -nz)
        # brighter looking up, plus face direction
        return tuple(clamp(c0 * sh) for c0 in out)

    for r in range(rows):
        z0 = 0.08 + r * row_h
        zc = z0 + row_h * 0.5
        off = 0.0 if r % 2 == 0 else brick_len * 0.5
        for c in range(cols + 1):
            cd = D_NEAR + c * brick_len + off
            if cd < D_NEAR + 0.2 or cd > D_FAR - 0.3:
                continue
            v = 0.84 + h01(r, c, side) * 0.3
            base = [0.31 * v, 0.32 * v, 0.4 * v]
            if r == 0 and h01(r, c, 5.3, side) < 0.35:
                base = [base[0] * 0.88, base[1] * 0.98, base[2] * 0.84]
            depth = 0.1 + h01(r, c, 1.7, side) * 0.07
            # brick is a box sticking into the corridor; paint uses world coords
            verts, tris = prim_cube()
            world = []
            for (vx, vy, vz) in verts:
                wx = xb + side * (vz - 0.5) * depth     # vz=-0.5 is the inner face
                world.append((wx, cd + vx * (brick_len - 0.1), zc + vy * (row_h - 0.085)))
            p.pieces.append(Piece(world, tris, (0.3, 0.31, 0.4), paint=lambda pt, n, b=base: brick_paint(pt, n, b)))
    # pillars (octagonal columns with base + capital)
    for pd in (0.15, 9.15, 18.15):
        px = side * (HW - 0.16)
        stone = (0.4, 0.41, 0.5)
        p.cone(0.33, 0.33, CH, (px, pd, CH / 2), seg=8, color=stone,
               paint=lambda pt, n: paint_stone((0.36, 0.37, 0.46))(pt, n) if False else _pillar_paint(pt, n))
        p.box((0.62, 0.66, 0.34), (px, pd, 0.17), color=stone, paint=lambda pt, n: _pillar_paint(pt, n, 0.95))
        p.box((0.66, 0.7, 0.3), (px, pd, CH - 0.2), color=stone, paint=lambda pt, n: _pillar_paint(pt, n, 0.72))
        p.box((0.5, 0.54, 0.12), (px, pd, 1.42), color=stone, paint=lambda pt, n: _pillar_paint(pt, n, 0.95))
    return m


def _pillar_paint(pt, n, mul=1.0):
    x, y, z = pt
    g = torch_glow(x, y, z)
    shade = 0.9 + 0.2 * max(0.0, n[2]) - 0.12 * abs(n[0]) * (1 if x < 0 else 1)
    base = [0.37 * mul * shade, 0.38 * mul * shade, 0.47 * mul * shade]
    out = [base[i] + (1.0, 0.56, 0.2)[i] * g * 0.8 for i in range(3)]
    return tuple(clamp(c) for c in out)


def build_corridor_ceiling():
    m = Model('corridor_ceiling', layout=(0, 0, 0))
    p = m.part('ceiling')
    # dark ceiling slab
    p.box((HW * 2 + 0.7, D_FAR - D_NEAR, 0.2), (0, (D_FAR + D_NEAR) / 2, CH + 0.1), color=(0.15, 0.15, 0.21),
          zrange=(CH - 0.5, CH + 0.4), shade=0.8)
    # wooden cross beams
    for i in range(11):
        d = D_NEAR + 0.4 + i * 2.15
        p.box((HW * 2 + 0.25, 0.24, 0.26), (0, d, CH - 0.13), color=(0.33, 0.22, 0.14),
              paint=lambda pt, n: _beam_paint(pt, n))
    # longitudinal beams
    for sx in (-1, 1):
        p.box((0.2, D_FAR - D_NEAR, 0.2), (sx * 0.95, (D_FAR + D_NEAR) / 2, CH - 0.1), color=(0.3, 0.2, 0.13),
              paint=lambda pt, n: _beam_paint(pt, n, 0.8))
    # hanging chains (simple dark links) + a few stalactite-ish stone spikes
    for (cx, cd, cl) in [(-0.55, 7.4, 0.9), (0.7, 11.6, 1.2), (-0.3, 14.3, 0.8), (0.5, 3.4, 0.6)]:
        p.box((0.06, 0.06, cl), (cx, cd, CH - 0.25 - cl * 0.5), color=(0.25, 0.27, 0.34), zrange=(CH - 2.2, CH - 0.2))
        p.cone(0.11, 0.03, 0.2, (cx, cd, CH - 0.3 - cl), seg=5, color=(0.3, 0.3, 0.38))
    return m


def _beam_paint(pt, n, mul=1.0):
    x, y, z = pt
    g = torch_glow(x, y, z)
    shade = 0.88 + 0.2 * max(0.0, -n[2]) - 0.18 * max(0.0, n[2])
    # beams are lit from below by torches
    base = [0.3 * mul * shade, 0.2 * mul * shade, 0.13 * mul * shade]
    out = [base[i] + (1.0, 0.55, 0.2)[i] * g * 0.34 for i in range(3)]
    return tuple(clamp(c) for c in out)


def build_corridor_end():
    m = Model('corridor_end', layout=(0, 0, 0))
    p = m.part('end')
    # back wall built from big blocks around a gothic arch doorway
    W = HW + 0.35
    for r in range(6):
        z0 = r * 0.72
        zc = z0 + 0.36
        for c in range(5):
            xc = -W + 0.5 + c * (W - 0.5) / 2.0
            # skip blocks inside the doorway opening
            if abs(xc) < 0.86 and zc < 2.75:
                continue
            v = 0.82 + h01(r, c, 4.2) * 0.3
            base = (0.27 * v, 0.28 * v, 0.36 * v)

            def end_paint(pt, n, base=base):
                x, y, z = pt
                g = torch_glow(x, y, z)
                sh = 0.86 + 0.2 * max(0.0, n[2]) - 0.2 * max(0.0, -n[2])
                return tuple(clamp(base[i] * sh + (1.0, 0.55, 0.2)[i] * g * 0.6) for i in range(3))

            p.box(((W - 0.5) / 2.0 - 0.06, 0.32, 0.68), (xc, D_FAR - 0.12, zc), color=base, paint=end_paint)
    # doorway darkness + glowing mist inside
    p.box((1.75, 0.1, 2.8), (0, D_FAR - 0.02, 1.4), color=(0.06, 0.1, 0.16), zrange=(0, 3.0))
    # arch stones around the opening
    for sx in (-1, 1):
        for k in range(4):
            p.box((0.34, 0.3, 0.62), (sx * 1.02, D_FAR - 0.22, 0.34 + k * 0.66), color=(0.4, 0.41, 0.5),
                  paint=lambda pt, n: _pillar_paint(pt, n, 0.92))
        # curved arch blocks
        for k in range(4):
            ang = math.radians(18 + k * 22)
            ax = sx * (0.9 + 0.34 * math.cos(ang) * 0.55)
            az = 2.75 + 0.35 * math.sin(ang)
            p.box((0.3, 0.32, 0.42), (ax, D_FAR - 0.22, az), rot=(0, sx * (-18 - k * 20), 0), color=(0.4, 0.41, 0.5),
                  paint=lambda pt, n: _pillar_paint(pt, n, 0.92))
    p.box((0.72, 0.32, 0.42), (0, D_FAR - 0.22, 3.18), color=(0.42, 0.43, 0.52), paint=lambda pt, n: _pillar_paint(pt, n, 0.95))
    # portcullis bars inside the arch
    for bx in (-0.62, -0.31, 0.0, 0.31, 0.62):
        p.box((0.075, 0.09, 2.6), (bx, D_FAR - 0.32, 1.35), color=(0.24, 0.26, 0.33), zrange=(0, 2.8))
    for bz in (0.7, 1.5, 2.25):
        p.box((1.55, 0.09, 0.075), (0, D_FAR - 0.33, bz), color=(0.24, 0.26, 0.33), zrange=(0, 2.8))
    return m


def build_stub():
    # decorative fallen/broken pillar stub for prop placement
    m = Model('stub', layout=(7.8, -7.0, 0))
    p = m.part('stub')
    p.cone(0.3, 0.26, 0.95, (0, 0, 0.475), seg=8, color=(0.4, 0.41, 0.5), zrange=(0, 0.95))
    p.box((0.6, 0.6, 0.22), (0, 0, 0.11), color=(0.4, 0.41, 0.5), zrange=(0, 0.22))
    return m


# ===========================================================================
# EXPORT + BLENDER SCENE
# ===========================================================================
def face_normal(pts):
    a, b, c = Vector(pts[0]), Vector(pts[1]), Vector(pts[2])
    return (b - a).cross(c - a).normalized()


def export_model(model):
    zs = []
    for part in model.parts:
        for piece in part.pieces:
            for v in piece.verts:
                zs.append(v[2])
    bounds = (min(zs), max(zs))
    parts_out = []
    mesh_parts = []
    for part in model.parts:
        pv = part.pivot
        pos_bytes = bytearray()
        col_bytes = bytearray()
        local_verts = []
        local_tris = []
        corner_cols = []
        for piece in part.pieces:
            painter = piece.paint
            for tri in piece.tris:
                pts = [piece.verts[i] for i in tri]
                n = face_normal(pts)
                variants = [(pts, n)]
                if piece.twosided:
                    variants.append(([pts[0], pts[2], pts[1]], (-n[0], -n[1], -n[2])))
                for vpts, vn in variants:
                    base_idx = len(local_verts)
                    for p in vpts:
                        if painter is not None:
                            c = painter(p, vn)
                        else:
                            c = default_paint(piece, p, vn, bounds)
                        pc_rel = (p[0] - pv[0], p[2] - pv[2], -(p[1] - pv[1]))
                        pos_bytes += struct.pack('<hhh',
                                                 int(round(pc_rel[0] * 1000)),
                                                 int(round(pc_rel[1] * 1000)),
                                                 int(round(pc_rel[2] * 1000)))
                        col_bytes += bytes((int(round(clamp(c[0]) * 255)),
                                            int(round(clamp(c[1]) * 255)),
                                            int(round(clamp(c[2]) * 255))))
                        local_verts.append((p[0] - pv[0], p[1] - pv[1], p[2] - pv[2]))
                        corner_cols.append((clamp(c[0]), clamp(c[1]), clamp(c[2]), 1.0))
                    local_tris.append((base_idx, base_idx + 1, base_idx + 2))
        parts_out.append({
            'name': part.name,
            'pivot': [round(pv[0], 3), round(pv[2], 3), round(-pv[1], 3)],
            'pos': base64.b64encode(bytes(pos_bytes)).decode('ascii'),
            'col': base64.b64encode(bytes(col_bytes)).decode('ascii'),
        })
        mesh_parts.append((part.name, pv, local_verts, local_tris, corner_cols))
    out = {'parts': parts_out}
    if model.crown is not None:
        cx, cy, cz, cs = model.crown
        out['crown'] = [round(cx, 3), round(cz, 3), round(-cy, 3), round(cs, 3)]
    return out, mesh_parts, bounds


def ensure_collection(name):
    coll = bpy.data.collections.get(name)
    if coll is None:
        coll = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(coll)
    return coll


def emission_material():
    mat = bpy.data.materials.get('DungeonVertexColor')
    if mat is not None:
        return mat
    mat = bpy.data.materials.new('DungeonVertexColor')
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputMaterial')
    em = nt.nodes.new('ShaderNodeEmission')
    attr = nt.nodes.new('ShaderNodeVertexColor')
    attr.layer_name = 'Col'
    nt.links.new(attr.outputs['Color'], em.inputs['Color'])
    nt.links.new(em.outputs['Emission'], out.inputs['Surface'])
    em.inputs['Strength'].default_value = 1.0
    return mat


def make_blender_object(model_name, part_name, pivot, verts, tris, corner_cols, layout, material, coll):
    mesh = bpy.data.meshes.new(f'{model_name}_{part_name}')
    mesh.from_pydata(verts, [], tris)
    mesh.update()
    attr = mesh.color_attributes.new(name='Col', type='BYTE_COLOR', domain='CORNER')
    for i, c in enumerate(corner_cols):
        try:
            attr.data[i].color_srgb = (c[0], c[1], c[2], 1.0)
        except Exception:
            attr.data[i].color = (c[0], c[1], c[2], 1.0)
    mesh.materials.append(material)
    obj = bpy.data.objects.new(f'{model_name}_{part_name}', mesh)
    lx, ly, lz = layout
    obj.location = (lx + pivot.x, ly + pivot.y, lz + pivot.z)
    coll.objects.link(obj)
    return obj


def clear_scene():
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.object.delete(use_global=False)
    for block in (bpy.data.meshes, bpy.data.materials, bpy.data.cameras, bpy.data.lights, bpy.data.collections):
        for item in list(block):
            if item.users == 0 or block in (bpy.data.meshes, bpy.data.materials):
                try:
                    block.remove(item)
                except Exception:
                    pass
    for c in list(bpy.data.collections):
        try:
            bpy.data.collections.remove(c)
        except Exception:
            pass


def main():
    clear_scene()
    layout = {
        'skeleton': (-9.6, 0, 0), 'rat': (-6.3, 0, 0), 'spider': (-3.0, 0, 0), 'slime': (0.3, 0, 0),
        'ogre': (3.7, 0, 0), 'wizard': (7.0, 0, 0), 'mimic': (10.3, 0, 0),
    }
    models = [
        build_skeleton(), build_rat(), build_spider(), build_slime(), build_ogre(), build_wizard(), build_mimic(),
        build_shield(), build_sword(), build_crown(), build_torch(), build_torch_flame(), build_barrel(),
        build_crate(), build_banner(), build_bones(), build_stub(),
        build_corridor_floor(), build_corridor_wall(-1), build_corridor_wall(1), build_corridor_ceiling(),
        build_corridor_end(),
    ]
    # big environment models get their own collections; disable overlap in the .blend layout by
    # leaving them at the origin (the corridor is built straight into the .blend at the origin)
    for mdl in models:
        if mdl.name not in layout:
            layout[mdl.name] = (0, 0, 0)

    material = emission_material()
    exported = {}
    total_verts = 0
    for mdl in models:
        data, mesh_parts, bounds = export_model(mdl)
        exported[mdl.name] = data
        coll = ensure_collection(f'DD_{mdl.name}')
        lx, ly, lz = (mdl.layout if mdl.name in ('shield', 'sword', 'crown', 'torch', 'flame', 'barrel', 'crate', 'banner', 'bones', 'stub') else layout[mdl.name])
        for (part_name, pv, verts, tris, corner_cols) in mesh_parts:
            make_blender_object(mdl.name, part_name, pv, verts, tris, corner_cols, (lx, ly, lz), material, coll)
            total_verts += len(verts)
        print(f'  {mdl.name}: {len(data["parts"])} part(s), {len(mesh_parts) and sum(len(mp[2]) for mp in mesh_parts)} verts')

    # save the .blend
    os.makedirs(BLEND_DIR, exist_ok=True)
    blend_path = os.path.join(BLEND_DIR, 'danger-dungeon.blend')
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)

    # write JS module
    header = (
        "// GENERATED by blender/build_models.py -- do not edit by hand.\n"
        "// Low-poly, vertex-painted models for Danger Dungeon. Every part is a non-indexed\n"
        "// triangle soup: 'pos' is base64 of little-endian int16 x,y,z in millimetres relative\n"
        "// to the part pivot (game Y-up space), 'col' is base64 of RGB bytes per corner. The\n"
        "// colours are rendered unlit: the paint is the light, no lights and no shadows.\n"
    )
    body = "export const MODELS = " + json.dumps(exported, separators=(',', ':')) + ";\n"
    os.makedirs(os.path.dirname(OUT_JS), exist_ok=True)
    with open(OUT_JS, 'w', encoding='utf-8') as f:
        f.write(header + body)
    print(f'wrote {OUT_JS} ({len(body) / 1024:.1f} KB), {total_verts} vertices, saved {blend_path}')


if __name__ == '__main__':
    main()
