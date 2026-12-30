"""Render quick unlit preview contact sheets of the generated models.

Run inside Blender with the danger-dungeon.blend loaded (or right after build_models.py).
    runpy.run_path("blender/render_preview.py")  # renders the default set
or call render_set("monsters" | "props" | "corridor" | "monster:<name>")
"""
import bpy
import math
import os
from mathutils import Vector


def _scene_setup(w, h):
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    scene.render.resolution_x = w
    scene.render.resolution_y = h
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.film_transparent = False
    scene.view_settings.view_transform = 'Standard'
    scene.view_settings.look = 'None'
    scene.view_settings.exposure = 0.0
    scene.view_settings.gamma = 1.0
    world = bpy.data.worlds.get('PreviewWorld') or bpy.data.worlds.new('PreviewWorld')
    world.use_nodes = True
    bg = world.node_tree.nodes.get('Background')
    if bg:
        bg.inputs[0].default_value = (0.012, 0.014, 0.028, 1.0)
        bg.inputs[1].default_value = 1.0
    scene.world = world
    # no lights: the vertex colours are rendered through an emission material
    for o in list(bpy.data.objects):
        if o.type in ('LIGHT', 'CAMERA'):
            bpy.data.objects.remove(o, do_unlink=True)


def _camera(loc, target, ortho_scale=None, lens=50):
    cam_data = bpy.data.cameras.new('PreviewCam')
    cam = bpy.data.objects.new('PreviewCam', cam_data)
    bpy.context.scene.collection.objects.link(cam)
    cam.location = Vector(loc)
    direction = Vector(target) - Vector(loc)
    cam.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    if ortho_scale is not None:
        cam_data.type = 'ORTHO'
        cam_data.ortho_scale = ortho_scale
    else:
        cam_data.lens = lens
    bpy.context.scene.camera = cam
    return cam


def _show(prefixes, clear_cam=True):
    for coll in bpy.data.collections:
        hidden = True
        for pre in prefixes:
            if coll.name == f'DD_{pre}' or coll.name.startswith(f'DD_{pre}'):
                hidden = False
        coll.hide_render = hidden
        coll.hide_viewport = hidden


def _render(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.context.scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
    print('rendered', path)


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'blender', 'previews')


def render_set(kind):
    if kind == 'monsters':
        _scene_setup(1800, 560)
        _show(['skeleton', 'rat', 'spider', 'slime', 'ogre', 'wizard', 'mimic'])
        _camera((0.35, -20, 1.5), (0.35, 0, 1.5), ortho_scale=25.5)
        _render(os.path.join(OUT, 'monsters.png'))
    elif kind.startswith('monster:'):
        name = kind.split(':', 1)[1]
        _scene_setup(560, 640)
        _show([name])
        offs = {'skeleton': -9.6, 'rat': -6.3, 'spider': -3.0, 'slime': 0.3, 'ogre': 3.7, 'wizard': 7.0, 'mimic': 10.3}
        # re-use crown collection too, positioned roughly on top
        x = offs[name]
        _show([name, 'crown'])
        # hide all crown objects, then place copies? For preview just show monster without crown to avoid layout overlap
        for coll in bpy.data.collections:
            if coll.name.startswith('DD_crown'):
                coll.hide_render = True
        _camera((x, -12, 1.45), (x, 0, 1.45), lens=80)
        _render(os.path.join(OUT, f'monster_{name}.png'))
    elif kind == 'props':
        _scene_setup(1400, 520)
        _show(['shield', 'sword', 'crown', 'torch', 'flame', 'barrel', 'crate', 'banner', 'bones', 'stub'])
        _camera((4.0, -16, 0.8), (4.0, -7.5, 0.8), ortho_scale=11.5)
        _render(os.path.join(OUT, 'props.png'))
    elif kind == 'corridor':
        _scene_setup(480, 800)
        _show(['corridor_floor', 'corridor_wall_left', 'corridor_wall_right', 'corridor_ceiling', 'corridor_end'])
        _camera((0.0, 0.0, 1.55), (0.0, 10.0, 1.42), lens=22)
        _render(os.path.join(OUT, 'corridor.png'))


if __name__ == '__main__':
    render_set('monsters')
    render_set('corridor')
    render_set('props')
