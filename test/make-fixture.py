# 生成端到端测试用的整场景 GLB（模拟 Unity 导出物：共享 mesh 的多实例 + 未链接复制 + 相机灯光）
# 运行：blender --background --python make-fixture.py -- <输出.glb>
import sys
import math
from math import radians

import bpy

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
out_path = argv[0] if argv else "fixture.glb"

# 清场
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete()

# ---- 原型 mesh 数据块：椅子（座面+靠背，两块 mesh）、桌子（桌面）----
seat_mesh = bpy.data.meshes.new("Seat")
seat_mesh.from_pydata(
    [(-0.225, -0.225, 0), (0.225, -0.225, 0), (0.225, 0.225, 0), (-0.225, 0.225, 0),
     (-0.225, -0.225, 0.045), (0.225, -0.225, 0.045), (0.225, 0.225, 0.045), (-0.225, 0.225, 0.045)],
    [],
    [(0, 1, 2, 3), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)],
)
back_mesh = bpy.data.meshes.new("Back")
back_mesh.from_pydata(
    [(-0.225, 0, 0), (0.225, 0, 0), (0.225, 0, 0.55), (-0.225, 0, 0.55)],
    [],
    [(0, 1, 2, 3)],
)
table_mesh = bpy.data.meshes.new("TableTop")
table_mesh.from_pydata(
    [(-0.7, -0.5, 0), (0.7, -0.5, 0), (0.7, 0.5, 0), (-0.7, 0.5, 0),
     (-0.7, -0.5, 0.05), (0.7, -0.5, 0.05), (0.7, 0.5, 0.05), (-0.7, 0.5, 0.05)],
    [],
    [(0, 1, 2, 3), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)],
)

def instance(mesh, name, parent, loc):
    o = bpy.data.objects.new(name, mesh)
    o.location = loc
    o.parent = parent
    bpy.context.collection.objects.link(o)
    return o

def place(src_meshes, root_name, loc, rot_z=0.0):
    """按共享 mesh 实例化一组物体（= Unity 同一 prefab 的多实例）"""
    parent = bpy.data.objects.new(root_name, None)
    parent.empty_display_size = 0.1
    parent.location = loc
    parent.rotation_euler[2] = radians(rot_z)
    bpy.context.collection.objects.link(parent)
    for m in src_meshes:
        instance(m, m.name, parent, (0, 0, 0.4 if m.name == "Seat" else 0))
    return parent

# 椅子 ×3：共享 mesh（链接复制语义），不同位置/朝向
chair_pos = [(-1.1, 0.0, 0.0, 15), (1.1, 0.0, 0.0, -15), (0.0, 1.2, 0.0, 180)]
for i, (x, y, z, rz) in enumerate(chair_pos):
    place([seat_mesh, back_mesh], "Chair" if i == 0 else f"Chair.{i:03d}", (x, y, z), rz)

# 桌子 ×2：未链接复制（各自独立 mesh 数据块，几何相同）——验证内容级去重
for i, (x, y) in enumerate([(-0.1, -0.9), (0.9, 1.8)]):
    topo = table_mesh.copy()  # 独立数据块、相同几何
    topo.name = f"TableTop.{i}" if i else "TableTop"
    parent = bpy.data.objects.new("Table" if i == 0 else f"Table.{i:03d}", None)
    parent.location = (x, y, 0)
    parent.empty_display_size = 0.1
    bpy.context.collection.objects.link(parent)
    instance(topo, topo.name, parent, (0, 0, 0.6))

# 独有物体 ×2：球（拉丁名）、中文名圆柱（slug 退哈希）
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.35, location=(2.4, -1.4, 0.35))
bpy.context.active_object.name = "Lamp"
bpy.ops.mesh.primitive_cylinder_add(radius=0.3, depth=1.2, location=(-2.5, 1.8, 0.6))
bpy.context.active_object.name = "柜子"

# 相机 + 灯光
bpy.ops.object.camera_add(location=(4.2, -4.2, 2.8), rotation=(radians(63), 0, radians(45)))
bpy.ops.object.light_add(type='SUN', location=(3, 3, 4))
bpy.context.active_object.data.energy = 1000
bpy.ops.object.light_add(type='POINT', location=(0, 0, 2.2))
bpy.context.active_object.data.energy = 80

bpy.ops.export_scene.gltf(
    filepath=out_path,
    export_format='GLB',
    export_cameras=True,
    export_lights=True,
)
print(f"FIXTURE_DONE {out_path}")
