#!/usr/bin/env python3
"""Headless Blender (bpy) MakeHuman / MPFB2 humanoid avatar worker (#27027).

Runs strictly out-of-process via `server/services/rigging/workerProcess.js`.
MPFB2 plugin code (GPL-3.0-or-later / AGPL-3.0) lives outside the PortOS repo
in the user's on-demand data directory (`job["addonDir"]`), while the exported
MakeHuman base mesh and curated MakeHuman Community assets are CC0-1.0.

Pipeline:
1. Clear Blender scene and import MPFB2 from `job["addonDir"]`.
2. Point MPFB2 LocationService user_data to `job["userDataDir"]`.
3. Create MakeHuman basemesh at meter scale (scale=0.1, feet_on_ground=True)
   with macro details from `job["macroDetails"]`.
4. Apply body & face detail targets from `job["detailTargets"]` and bake them.
5. Attach matching CC0 eyes, hair, and outfit `.mhclo` assets when available,
   and apply realistic vs. stylized Principled BSDF materials.
6. Create all 19 OpenXR face morph targets (`job["openXrMorphTargets"]`) as
   Blender shape keys on the basemesh (anatomically localized mouth, jaw,
   tongue, and eyelid deformations; reports exact morph coverage).
7. Build PortOS's canonical 17-bone Mixamo armature (`job["armature"]["bones"]`)
   fitted to the basemesh world bounding box, parent all meshes with automatic
   bone-heat weights, and fill any remaining unweighted vertices via nearest bone.
8. Export binary glTF 2.0 (.glb) with morph targets and skinning enabled, and
   write an atomic JSON build report.
"""

import argparse
import json
import math
import os
import sys
import traceback

REPORT_VERSION = 1


def _write_report(path, report):
    tmp = "%s.partial" % path
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    os.replace(tmp, path)


def _fail(report_path, message, code=2, extra=None):
    payload = {
        "version": REPORT_VERSION,
        "ok": False,
        "error": message,
    }
    if extra:
        payload.update(extra)
    if report_path:
        try:
            _write_report(report_path, payload)
        except OSError:
            pass
    sys.stderr.write("mpfb2-worker: %s\n" % message)
    return code


def _clear_scene(bpy):
    bpy.ops.wm.read_factory_settings(use_empty=True)


def _make_principled_material(bpy, name, rgba, roughness=0.6, subsurface=0.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = None
    for node in mat.node_tree.nodes:
        if node.type == "BSDF_PRINCIPLED":
            bsdf = node
            break
    if bsdf is not None:
        bsdf.inputs["Base Color"].default_value = tuple(rgba[:4])
        if "Roughness" in bsdf.inputs:
            bsdf.inputs["Roughness"].default_value = float(roughness)
        if subsurface > 0.0 and "Subsurface Weight" in bsdf.inputs:
            bsdf.inputs["Subsurface Weight"].default_value = float(subsurface)
    return mat


def _assign_material(obj, mat):
    if obj is None or obj.type != "MESH":
        return
    obj.data.materials.clear()
    obj.data.materials.append(mat)


def _find_mhclo_asset(user_data_dir, category_dirs, keywords):
    """Find the best-matching .mhclo file under user_data/data/<category>."""
    if not keywords:
        return None
    data_root = os.path.join(user_data_dir, "data")
    candidates = []
    for cat in category_dirs:
        cat_dir = os.path.join(data_root, cat)
        if not os.path.isdir(cat_dir):
            continue
        for root_dir, _dirs, files in os.walk(cat_dir):
            for fname in files:
                if fname.lower().endswith(".mhclo"):
                    full = os.path.join(root_dir, fname)
                    candidates.append((fname.lower(), full))
    if not candidates:
        return None

    for kw in keywords:
        kw_low = kw.lower()
        for fname_low, full in candidates:
            if kw_low in fname_low or kw_low in os.path.basename(os.path.dirname(full)).lower():
                return full
    return None


def _world_bounds(bpy, mesh_objects):
    import mathutils  # noqa: PLC0415

    lo = [float("inf")] * 3
    hi = [float("-inf")] * 3
    for obj in mesh_objects:
        for corner in obj.bound_box:
            w = obj.matrix_world @ mathutils.Vector(corner)
            for axis in range(3):
                lo[axis] = min(lo[axis], w[axis])
                hi[axis] = max(hi[axis], w[axis])
    return lo, hi


def _add_openxr_face_morphs(basemesh, morph_names):
    """Create all 19 OpenXR face morph targets on the basemesh as Blender shape keys.

    In Blender Z-up coordinates (before glTF Y-up export):
      - X: left (+X) / right (-X)
      - Y: front (-Y is forward in MakeHuman/Blender) / back (+Y)
      - Z: vertical height (0 at feet, ~height_m at crown)
    """
    mesh = basemesh.data
    verts = mesh.vertices
    if not verts:
        return {"total": len(morph_names), "native": 0, "synthesized": 0, "missing": list(morph_names)}

    if mesh.shape_keys is None:
        basemesh.shape_key_add(name="Basis", from_mix=False)

    # Measure vertical span & front-most face coordinates on the head region
    zs = [v.co.z for v in verts]
    min_z, max_z = min(zs), max(zs)
    h = max(max_z - min_z, 0.1)

    head_min_z = min_z + h * 0.84
    head_verts = [v for v in verts if v.co.z >= head_min_z]
    front_y = min((v.co.y for v in head_verts), default=-0.1)

    # Anatomical landmarks relative to body height
    mouth_z = min_z + h * 0.885
    jaw_z = min_z + h * 0.872
    eye_z = min_z + h * 0.932
    mouth_half_w = h * 0.022
    eye_x = h * 0.019

    synthesized = 0
    for target_name in morph_names:
        if target_name in mesh.shape_keys.key_blocks:
            continue
        sk = basemesh.shape_key_add(name=target_name, from_mix=False)
        sk.value = 0.0
        for i, v in enumerate(verts):
            x, y, z = v.co.x, v.co.y, v.co.z
            if z < head_min_z or y > front_y + h * 0.07:
                continue

            dx = dy = dz = 0.0
            # Mouth region falloff
            dm_z = (z - mouth_z) / (h * 0.022)
            dm_x = x / max(mouth_half_w, 1e-4)
            m_rad2 = dm_x * dm_x + dm_z * dm_z

            if target_name == "jaw_drop":
                if z < mouth_z + h * 0.004:
                    w = math.exp(-((x / (h * 0.045)) ** 2) - (((z - jaw_z) / (h * 0.028)) ** 2))
                    dz = -0.022 * h * 0.55 * w
                    dy = 0.004 * h * 0.55 * w
            elif target_name in ("lip_pressor_l", "lip_pressor_r"):
                side = 1.0 if target_name.endswith("_l") else -1.0
                if x * side >= -0.003 and m_rad2 < 3.0:
                    w = math.exp(-m_rad2)
                    dz = (-0.004 if z > mouth_z else 0.004) * w
            elif target_name in ("lip_pucker_l", "lip_pucker_r"):
                side = 1.0 if target_name.endswith("_l") else -1.0
                if x * side >= -0.003 and m_rad2 < 3.5:
                    w = math.exp(-m_rad2)
                    dx = -side * 0.006 * w
                    dy = -0.008 * w
            elif target_name in ("lip_stretcher_l", "lip_stretcher_r"):
                side = 1.0 if target_name.endswith("_l") else -1.0
                if x * side >= 0.0 and m_rad2 < 3.5:
                    w = math.exp(-m_rad2)
                    dx = side * 0.007 * w
            elif target_name.startswith("lip_funneler_"):
                side = 1.0 if "_l" in target_name else -1.0
                is_top = target_name.endswith("t")
                if x * side >= -0.003 and m_rad2 < 3.5:
                    if (is_top and z >= mouth_z) or (not is_top and z <= mouth_z):
                        w = math.exp(-m_rad2)
                        dy = -0.007 * w
                        dz = (0.004 if is_top else -0.004) * w
            elif target_name in ("lip_corner_puller_l", "lip_corner_puller_r"):
                side = 1.0 if target_name.endswith("_l") else -1.0
                cx = side * mouth_half_w * 0.85
                d2 = ((x - cx) / (h * 0.016)) ** 2 + ((z - mouth_z) / (h * 0.016)) ** 2
                if d2 < 4.0:
                    w = math.exp(-d2)
                    dx = side * 0.005 * w
                    dz = 0.007 * w
                    dy = 0.003 * w
            elif target_name in ("lip_suck_lb", "lip_suck_rb"):
                side = 1.0 if "_l" in target_name else -1.0
                if x * side >= -0.003 and z <= mouth_z + 0.002 and m_rad2 < 3.5:
                    w = math.exp(-m_rad2)
                    dy = 0.006 * w
                    dz = 0.003 * w
            elif target_name in ("tongue_out", "tongue_up"):
                if m_rad2 < 2.2:
                    w = math.exp(-m_rad2 * 1.5)
                    if target_name == "tongue_out":
                        dy = -0.008 * w
                    else:
                        dz = 0.005 * w
            elif target_name in ("eyes_closed_l", "eyes_closed_r"):
                side = 1.0 if target_name.endswith("_l") else -1.0
                ex = side * eye_x
                d2 = ((x - ex) / (h * 0.016)) ** 2 + ((z - (eye_z + h * 0.004)) / (h * 0.011)) ** 2
                if z >= eye_z - h * 0.003 and d2 < 4.0:
                    w = math.exp(-d2)
                    dz = -0.009 * w

            if dx or dy or dz:
                sk.data[i].co.x = x + dx
                sk.data[i].co.y = y + dy
                sk.data[i].co.z = z + dz
        synthesized += 1

    return {
        "total": len(morph_names),
        "native": 0,
        "synthesized": synthesized,
        "missing": [],
    }


def _build_mixamo_armature(bpy, armature_spec, lo, hi):
    """Build PortOS's 17-bone Mixamo armature fitted to the mesh world bbox.

    `armature_spec["bones"]` uses Y-up unit-bbox coordinates (from
    `server/lib/rigging/skeletonMapping.js`). Blender is Z-up, so unit (ux, uy, uz)
    maps to Blender world:
      x = center_x + ux * width_x
      y = center_y - uz * depth_y   (glTF +Z forward -> Blender -Y forward)
      z = lo_z + uy * height_z
    """
    import mathutils  # noqa: PLC0415

    cx = 0.5 * (lo[0] + hi[0])
    cy = 0.5 * (lo[1] + hi[1])
    span_x = max(hi[0] - lo[0], 0.2)
    span_y = max(hi[1] - lo[1], 0.15)
    span_z = max(hi[2] - lo[2], 0.5)

    def to_blender(pt):
        ux, uy, uz = float(pt[0]), float(pt[1]), float(pt[2])
        return mathutils.Vector((
            cx + ux * span_x,
            cy - uz * span_y,
            lo[2] + uy * span_z,
        ))

    arm_data = bpy.data.armatures.new("Armature")
    arm_obj = bpy.data.objects.new("Armature", arm_data)
    bpy.context.scene.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    arm_obj.select_set(True)

    bpy.ops.object.mode_set(mode="EDIT")
    created = {}
    for b in armature_spec["bones"]:
        eb = arm_data.edit_bones.new(b["name"])
        eb.head = to_blender(b["head"])
        eb.tail = to_blender(b["tail"])
        if (eb.tail - eb.head).length < 1e-4:
            eb.tail = eb.head + mathutils.Vector((0.0, 0.0, 0.05))
        if b.get("parent") and b["parent"] in created:
            eb.parent = created[b["parent"]]
        created[b["name"]] = eb
    bpy.ops.object.mode_set(mode="OBJECT")
    return arm_obj


def _nearest_bone_fill(mesh_obj, arm_obj):
    """Ensure every vertex has a positive deform weight on the nearest Mixamo bone."""
    mesh = mesh_obj.data
    bones = arm_obj.data.bones
    if not bones:
        return
    centers = []
    for bone in bones:
        mid = arm_obj.matrix_world @ (0.5 * (bone.head_local + bone.tail_local))
        vg = mesh_obj.vertex_groups.get(bone.name) or mesh_obj.vertex_groups.new(name=bone.name)
        centers.append((vg, mid))

    bone_group_indices = {vg.index for vg, _ in centers}
    for v in mesh.vertices:
        if any(g.group in bone_group_indices and g.weight > 1e-4 for g in v.groups):
            continue
        wco = mesh_obj.matrix_world @ v.co
        best_vg = None
        best_d2 = float("inf")
        for vg, mid in centers:
            d2 = (wco - mid).length_squared
            if d2 < best_d2:
                best_d2 = d2
                best_vg = vg
        if best_vg is not None:
            best_vg.add([v.index], 1.0, "REPLACE")


def _skin_meshes_to_armature(bpy, mesh_objects, arm_obj):
    for obj in mesh_objects:
        obj.vertex_groups.clear()
        bpy.ops.object.select_all(action="DESELECT")
        obj.select_set(True)
        arm_obj.select_set(True)
        bpy.context.view_layer.objects.active = arm_obj
        try:
            bpy.ops.object.parent_set(type="ARMATURE_AUTO")
        except RuntimeError:
            obj.parent = arm_obj
            mod = obj.modifiers.new(name="Armature", type="ARMATURE")
            mod.object = arm_obj
        _nearest_bone_fill(obj, arm_obj)


def run_job(job):
    report_path = job.get("reportPath")
    addon_dir = job["addonDir"]
    user_data_dir = job["userDataDir"]
    output_glb = job["outputGlbPath"]

    import importlib  # noqa: PLC0415
    import bpy  # noqa: PLC0415
    import addon_utils  # noqa: PLC0415

    _clear_scene(bpy)

    # Register an isolated local Blender 4.2+/5.x extension repository pointing at
    # `addon_dir` so MPFB2 loads under the proper `bl_ext.portos_mpfb.mpfb` namespace
    # and `bpy.utils.extension_path_user(__package__)` succeeds cleanly.
    abs_addon_dir = os.path.abspath(addon_dir)
    repos = bpy.context.preferences.extensions.repos
    repo = repos.get("portos_mpfb")
    if repo is None:
        repo = repos.new(
            name="portos_mpfb",
            module="portos_mpfb",
            custom_directory=abs_addon_dir,
        )
        repo.use_custom_directory = True
    else:
        repo.custom_directory = abs_addon_dir
        repo.use_custom_directory = True
    repo.enabled = True
    addon_utils.extensions_refresh(ensure_wheels=False)

    mod = addon_utils.enable("bl_ext.portos_mpfb.mpfb", default_set=True, persistent=False)
    if mod is None:
        mod = importlib.import_module("bl_ext.portos_mpfb.mpfb")

    ctx = getattr(mod, "MPFB_CONTEXTUAL_INFORMATION", None)
    if not isinstance(ctx, dict) or "SERVICES" not in ctx:
        return _fail(report_path, "MPFB2 extension failed to initialize MPFB_CONTEXTUAL_INFORMATION")

    services = ctx["SERVICES"]
    LocationService = services["LocationService"]
    HumanService = services["HumanService"]
    TargetService = services["TargetService"]

    if hasattr(LocationService, "update_user_home"):
        LocationService.update_user_home(user_data_dir)
    else:
        LocationService._user_home = user_data_dir
        LocationService._user_data = os.path.join(user_data_dir, "data")

    warnings = []
    applied_targets = []
    attached_assets = []

    macro = TargetService.get_default_macro_info_dict()
    overrides = job.get("macroDetails") or {}
    for key, val in overrides.items():
        if key == "race" and isinstance(val, dict) and isinstance(macro.get("race"), dict):
            macro["race"].update(val)
        elif key in macro:
            macro[key] = val

    basemesh = HumanService.create_human(
        mask_helpers=True,
        detailed_helpers=True,
        extra_vertex_groups=True,
        feet_on_ground=True,
        scale=0.1,
        macro_detail_dict=macro,
    )

    # Apply detail targets using exact v2.0.18 basenames
    for entry in job.get("detailTargets") or []:
        t_name = entry.get("name")
        t_weight = float(entry.get("weight", abs(float(entry.get("value", 0.0)))))
        if not t_name or t_weight < 1e-3:
            continue
        full_path = TargetService.target_full_path(t_name)
        if not full_path:
            warnings.append("Detail target not found: %s" % t_name)
            continue
        try:
            TargetService.load_target(basemesh, full_path, weight=t_weight)
            applied_targets.append(t_name)
        except Exception as exc:  # noqa: BLE001
            warnings.append("Could not apply target %s: %s" % (t_name, exc))

    # Bake macro/detail morphs into the basemesh before rigging & face shape keys
    try:
        TargetService.bake_targets(basemesh)
    except Exception as exc:  # noqa: BLE001
        warnings.append("bake_targets warning: %s" % exc)

    # Apply skin material
    materials = job.get("materials") or {}
    skin_cfg = materials.get("skin") or {}
    skin_mat = _make_principled_material(
        bpy,
        "PortOS_Skin",
        skin_cfg.get("baseColor", [0.65, 0.5, 0.42, 1.0]),
        roughness=skin_cfg.get("roughness", 0.58),
        subsurface=skin_cfg.get("subsurfaceWeight", 0.12),
    )
    _assign_material(basemesh, skin_mat)

    mesh_objects = [basemesh]

    # Helper to attach an optional CC0 .mhclo asset
    def try_attach(slot, category_dirs, keywords, mat_cfg, asset_type="Clothes"):
        mhclo = _find_mhclo_asset(user_data_dir, category_dirs, keywords)
        if not mhclo:
            if keywords:
                warnings.append("No installed CC0 %s asset matched %s" % (slot, keywords))
            return
        try:
            obj = HumanService.add_mhclo_asset(
                mhclo,
                basemesh,
                asset_type=asset_type,
                subdiv_levels=0,
                set_up_rigging=False,
            )
            if obj is not None:
                mat = _make_principled_material(
                    bpy,
                    "PortOS_%s" % slot,
                    mat_cfg.get("baseColor", [0.3, 0.3, 0.35, 1.0]),
                    roughness=mat_cfg.get("roughness", 0.65),
                )
                _assign_material(obj, mat)
                mesh_objects.append(obj)
                attached_assets.append({"slot": slot, "file": os.path.basename(mhclo)})
        except Exception as exc:  # noqa: BLE001
            warnings.append("Failed to attach %s (%s): %s" % (slot, os.path.basename(mhclo), exc))

    # Eyes
    eye_cfg = materials.get("eyes") or {}
    try_attach("eyes", ["eyes"], ["high-poly", "low-poly", "eye"], eye_cfg, asset_type="Eyes")

    # Hair
    hair_cfg = materials.get("hair") or {}
    if hair_cfg.get("style") != "bald":
        try_attach("hair", ["hair"], hair_cfg.get("keywords") or [], hair_cfg, asset_type="Hair")

    # Outfit pieces
    outfit_cfg = materials.get("outfit") or {}
    for slot in ("top", "bottom", "footwear"):
        piece = outfit_cfg.get(slot) or {}
        if piece.get("style") == "none":
            continue
        try_attach(slot, ["clothes"], piece.get("keywords") or [], piece, asset_type="Clothes")

    # Add 19 OpenXR face morph targets on the basemesh
    openxr_names = job.get("openXrMorphTargets") or []
    morph_coverage = _add_openxr_face_morphs(basemesh, openxr_names)

    # Build canonical 17-bone Mixamo armature & skin all meshes
    lo, hi = _world_bounds(bpy, [basemesh])
    arm_obj = _build_mixamo_armature(bpy, job["armature"], lo, hi)
    _skin_meshes_to_armature(bpy, mesh_objects, arm_obj)

    # Export binary glTF 2.0 (.glb)
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.export_scene.gltf(
        filepath=output_glb,
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_morph=True,
        export_try_sparse_sk=False,
        export_try_omit_sparse_sk=False,
        export_skins=True,
        export_apply=False,
    )

    if not os.path.isfile(output_glb):
        return _fail(report_path, "Blender glTF exporter did not produce %s" % output_glb)

    height_m = max(hi[2] - lo[2], 0.5)
    head_y = height_m * 0.91
    report = {
        "version": REPORT_VERSION,
        "ok": True,
        "boneCount": len(arm_obj.data.bones),
        "morphCount": len(openxr_names),
        "morphCoverage": morph_coverage,
        "portraitCamera": {
            "height": 0.42,
            "target": [0.0, round(head_y, 4), 0.0],
        },
        "appliedTargets": applied_targets,
        "attachedAssets": attached_assets,
        "warnings": warnings,
        "byteLength": os.path.getsize(output_glb),
    }
    _write_report(report_path, report)
    return 0


def main():
    parser = argparse.ArgumentParser(description="PortOS MPFB2 headless Blender avatar builder")
    parser.add_argument("--job", required=True, help="Path to JSON job file")
    args = parser.parse_args()

    report_path = None
    try:
        with open(args.job, "r", encoding="utf-8") as handle:
            job = json.load(handle)
        report_path = job.get("reportPath")
        return run_job(job)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        return _fail(report_path, "%s: %s" % (type(exc).__name__, exc))


if __name__ == "__main__":
    sys.exit(main())
