/**
 * glTF/glb 文档级工具：装载、场景图、子树签名去重、子树提取、包围盒。
 * 全部基于 @gltf-transform，世界矩阵自行沿父链合成（本版本无 getWorldTransform）。
 */
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { prune, dedup, cloneDocument, transformMesh } from '@gltf-transform/functions'
import { createHash } from 'node:crypto'
import { mat4, vec3 } from 'gl-matrix'
import { walkWorld } from '../util/mat.js'

export function makeIO() {
  const io = new NodeIO()
  io.registerExtensions(ALL_EXTENSIONS)
  return io
}

/** 读 GLB/gltf 并合并等价 mesh/材质/贴图（内容级去重，让“复制出的相同物体”共享 mesh）。v4 的 read 是异步的 */
export async function loadDeduped(io, glbPath) {
  const doc = await io.read(glbPath)
  await doc.transform(dedup())
  return doc
}

/** 主 scene 的全部节点 + 世界矩阵 */
export function sceneGraph(scene) {
  return walkWorld(scene.listChildren())
}

// ---- 子树签名：结构 + mesh + 材质 + 后代 TRS；仅排除根摆放与名字 ----

export function makeSignature(root, doc) {
  const meshIdx = new Map(doc.getRoot().listMeshes().map((m, i) => [m, i]))
  const matIdx = new Map(doc.getRoot().listMaterials().map((m, i) => [m, i]))
  const visit = (node, isRoot = false) => {
    const mesh = node.getMesh()
    let self = '-'
    if (mesh) {
      const mats = mesh
        .listPrimitives()
        .map(p => {
          const m = p.getMaterial()
          return m == null ? '?' : 'm' + matIdx.get(m)
        })
        .join('|')
      self = `M${meshIdx.get(mesh)}(${mats})`
    }
    const kids = node.listChildren().map(n => visit(n)).sort().join(',')
    // Only the root placement is excluded. Descendant TRS defines model content.
    return `${self}:${isRoot ? '' : JSON.stringify(node.getMatrix())}[${kids}]`
  }
  return createHash('sha256').update(visit(root, true)).digest('hex')
}

/** 子树内是否含网格 */
export function subtreeHasMesh(node) {
  if (node.getMesh()) return true
  return node.listChildren().some(subtreeHasMesh)
}

/**
 * 模型根候选：从 scene 顶层下钻，穿过「无 mesh 的容器节点」（Blender 常见层级壳）。
 * 规则：有 mesh → 是模型根；无 mesh 但有子 → 继续下钻；叶子且无 mesh → 丢弃。
 */
export function modelRootCandidates(scene) {
  const out = []
  const visit = node => {
    if (subtreeHasMesh(node)) {
      out.push(node)
      return
    }
    node.listChildren().forEach(visit)
  }
  scene.listChildren().forEach(visit)
  return out
}

/**
 * 把子树提取成独立 Document（只含该子树的 scene）：
 * 克隆全档 → 按节点索引找回对应节点 → 挂到新 scene → 丢弃旧 scene → prune 清孤儿。
 * 返回 { doc, node }（node 为子树根在克隆档中的对应节点）。
 */
export async function extractSubtree(doc, node) {
  const sub = cloneDocument(doc)
  const allOld = doc.getRoot().listNodes()
  const idx = allOld.indexOf(node)
  if (idx < 0) throw new Error('extractSubtree: 节点不在文档中')
  const allNew = sub.getRoot().listNodes()
  const subNode = allNew[idx]
  const newScene = sub.createScene('scene')
  newScene.addChild(subNode)
  for (const s of sub.getRoot().listScenes()) {
    if (s !== newScene) s.dispose()
  }
  // prune 不摘"挂在已销毁场景下的孤儿节点"（如容器壳的旁支），显式清掉避免文件虚胖
  const kept = new Set(newScene.listChildren())
  let removed = true
  while (removed) {
    removed = false
    for (const n of sub.getRoot().listNodes()) {
      if (!n.getParentNode() && !kept.has(n)) {
        n.dispose()
        removed = true
      }
    }
  }
  sub.getRoot().setDefaultScene(newScene)
  await sub.transform(prune({ keepLeaves: true }))
  return { doc: sub, node: subNode }
}

/** Bake an affine root transform, including shear, into independent static meshes. */
export function bakeSubtree(doc, root, matrix) {
  const entries = walkWorld([root], matrix)
  for (const { node, world } of entries) {
    if (!node.getMesh()) continue
    if (node.getSkin() || node.getMesh().listPrimitives().some(p => p.listTargets().length)) {
      throw new Error(`剪切烘焙只支持静态网格: ${node.getName()}（请先烘焙蒙皮/形变）`)
    }
    const mesh = node.getMesh().clone()
    const singular = Math.abs(mat4.determinant(world)) < 1e-20
    if (singular) {
      for (const p of mesh.listPrimitives()) {
        const c = p.clone().setAttribute('NORMAL', null).setAttribute('TANGENT', null)
        mesh.removePrimitive(p).addPrimitive(c)
      }
    }
    transformMesh(mesh, world)
    node.setMesh(mesh)
  }
  for (const { node } of entries) {
    node.setTranslation([0, 0, 0]).setRotation([0, 0, 0, 1]).setScale([1, 1, 1])
    // Exact world matrices are placement metadata, never apply them twice.
    const { u2tWorldMatrix, ...extras } = node.getExtras()
    node.setExtras(extras)
  }
}

/**
 * 子树世界包围盒（遍历 entries 时已算好世界矩阵）。
 * POSITION accessor 的 min/max 8 个角点变换到世界后取并。
 */
export function subtreeBounds(entries) {
  const min = vec3.fromValues(Infinity, Infinity, Infinity)
  const max = vec3.fromValues(-Infinity, -Infinity, -Infinity)
  let found = false
  const corner = vec3.create()
  for (const { node, world } of entries) {
    const mesh = node.getMesh()
    if (!mesh) continue
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION')
      if (!pos) continue
      // getMin 需传入目标数组，否则未存 min 的 accessor 会抛错
      const pmin = pos.getMin([]) || null
      const pmax = pos.getMax([]) || null
      if (!pmin || !pmax || pmin.length < 3 || pmax.length < 3) continue
      for (let i = 0; i < 8; i++) {
        vec3.set(
          corner,
          i & 1 ? pmax[0] : pmin[0],
          i & 2 ? pmax[1] : pmin[1],
          i & 4 ? pmax[2] : pmin[2]
        )
        vec3.transformMat4(corner, corner, world)
        found = true
        vec3.min(min, min, corner)
        vec3.max(max, max, corner)
      }
    }
  }
  if (!found) return null
  return { min: Array.from(min), max: Array.from(max) }
}

/** glb-only 路径的相机/灯（Unity 路径走 sidecar） */
export function collectSceneSemantics(entries) {
  const cameras = []
  const lights = []
  for (const { node, world } of entries) {
    if (typeof node.getCamera === 'function' && node.getCamera()) {
      const { pos, target } = posAndForward(world)
      const cam = node.getCamera()
      const fovRad = typeof cam.getYFov === 'function' ? cam.getYFov() : null
      cameras.push({
        id: node.getName() || `camera-${cameras.length + 1}`,
        position: pos.map(v => Math.round(v * 1e4) / 1e4),
        target,
        ...(fovRad ? { fov: Math.round((fovRad * 180) / Math.PI) } : {}),
      })
    }
    // KHR_lights_punctual：getExtension 返回的就是 Light 实例
    const light = node.getExtension('KHR_lights_punctual')
    if (light) {
      lights.push({
        node: node.getName(),
        type: light.getType(),
        intensity: light.getIntensity(),
        color: light.getColor(),
        world: mat4.clone(world),
      })
    }
  }
  return { cameras, lights }
}

function posAndForward(m, forwardLen = 10) {
  const pos = [m[12], m[13], m[14]]
  const fwd = [-m[8], -m[9], -m[10]]
  const len = Math.hypot(...fwd) || 1
  const target = pos.map((p, i) => Math.round((p + (fwd[i] / len) * forwardLen) * 1e4) / 1e4)
  return { pos: pos.map(v => Math.round(v * 1e4) / 1e4), target }
}
