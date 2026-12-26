"""Headless Blender worker: converts a user-exported MetaHuman FBX to a self-contained GLB.

Invoked by server/services/humanoidAvatars/metahumanFbxConverter.js via PortOS's
rigging Python/bpy runtime. Preserves armature skins, shape keys (ARKit / MetaHuman
face morphs), and packed textures so PortOS can map face morphs to OpenXR targets.

Security isolation:
- For browser uploads (`allowExternalTextures: false`), external texture file
  references outside the isolated upload directory are rejected BEFORE Blender
  loads them, `use_image_search` is disabled, and `pack_all()` is skipped so
  untrusted FBX uploads cannot read host images into the exported GLB.
- For explicitly authorized host-control local imports (`allowExternalTextures: true`),
  sibling textures from Unreal Engine's Export to DCC are packed into the GLB.
"""
import argparse
import json
import os
import sys


def _is_within_root(candidate_path, allowed_root):
    try:
        real_root = os.path.realpath(allowed_root)
        real_cand = os.path.realpath(candidate_path)
        return os.path.commonpath([real_root, real_cand]) == real_root
    except ValueError:
        return False


def _install_image_isolation(allowed_root):
    import bpy_extras.image_utils as image_utils

    orig_load_image = image_utils.load_image

    def guarded_load_image(imagepath, dirname="", *args, **kwargs):
        raw = str(imagepath or "").strip()
        if not raw:
            return None
        candidate = raw if os.path.isabs(raw) else os.path.join(dirname or allowed_root, raw)
        if not _is_within_root(candidate, allowed_root):
            raise PermissionError(
                f"Blocked external texture reference outside upload directory: {raw}"
            )
        return orig_load_image(os.path.realpath(candidate), dirname="", *args, **kwargs)

    image_utils.load_image = guarded_load_image


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    args = parser.parse_args()

    with open(args.job, "r", encoding="utf-8") as handle:
        job = json.load(handle)

    input_fbx = job["inputFbx"]
    output_glb = job["outputGlb"]
    allow_external_textures = bool(job.get("allowExternalTextures", False))
    allowed_root = job.get("allowedRoot") or os.path.dirname(os.path.abspath(input_fbx))

    if not os.path.isfile(input_fbx):
        raise FileNotFoundError(f"Input FBX not found: {input_fbx}")

    import bpy

    bpy.ops.wm.read_factory_settings(use_empty=True)

    if not allow_external_textures:
        _install_image_isolation(allowed_root)

    bpy.ops.import_scene.fbx(
        filepath=input_fbx,
        use_anim=False,
        automatic_bone_orientation=True,
        use_image_search=allow_external_textures,
    )

    if allow_external_textures:
        try:
            bpy.ops.file.pack_all()
        except Exception:
            pass
    else:
        for img in list(getattr(bpy.data, "images", [])):
            if getattr(img, "packed_file", None) is not None:
                continue
            filepath = str(getattr(img, "filepath", "") or "").strip()
            if not filepath:
                continue
            abs_path = bpy.path.abspath(filepath) if hasattr(bpy, "path") else filepath
            if not _is_within_root(abs_path, allowed_root):
                raise PermissionError(
                    f"Blocked external image reference outside upload directory: {filepath}"
                )

    bpy.ops.export_scene.gltf(
        filepath=output_glb,
        export_format="GLB",
        export_morph=True,
        export_morph_normal=False,
        # Localized facial shapes would otherwise use sparse accessors, which
        # the bounded MetaHuman importer and Voice Call loader both reject.
        export_try_sparse_sk=False,
        export_try_omit_sparse_sk=False,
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
