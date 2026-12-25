"""Headless Blender worker: converts a user-exported MetaHuman FBX to a self-contained GLB.

Invoked by server/services/humanoidAvatars/metahumanFbxConverter.js via PortOS's
rigging Python/bpy runtime. Preserves armature skins, shape keys (ARKit / MetaHuman
face morphs), and packed textures so PortOS can map face morphs to OpenXR targets.
"""
import argparse
import json
import os
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    args = parser.parse_args()

    with open(args.job, "r", encoding="utf-8") as handle:
        job = json.load(handle)

    input_fbx = job["inputFbx"]
    output_glb = job["outputGlb"]

    if not os.path.isfile(input_fbx):
        raise FileNotFoundError(f"Input FBX not found: {input_fbx}")

    import bpy

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(
        filepath=input_fbx,
        use_anim=False,
        automatic_bone_orientation=True,
    )

    try:
        bpy.ops.file.pack_all()
    except Exception:
        pass

    bpy.ops.export_scene.gltf(
        filepath=output_glb,
        export_format="GLB",
        export_morph=True,
        export_morph_normal=False,
        export_skins=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
    )

    if not os.path.isfile(output_glb):
        raise RuntimeError("Blender glTF export did not produce an output GLB file.")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"MetaHuman FBX conversion failed: {exc}", file=sys.stderr)
        sys.exit(1)
