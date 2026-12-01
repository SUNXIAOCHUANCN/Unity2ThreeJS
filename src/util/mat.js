/**
 * 矩阵/四元数工具：世界矩阵合成、归一化矩阵、scene.json transform 分解。
 * 约定与 three.js 一致：列主序 mat4、四元数 [x,y,z,w]、欧拉角 XYZ 序（度）。
 */
import { glMatrix, mat4, mat3, quat, vec3 } from 'gl-matrix'

// Conversion math uses doubles; only vertex buffers need Float32 precision.
glMatrix.setMatrixArrayType(Array)

const QUAT_IDENTITY = [0, 0, 0, 1]

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/** 节点本地矩阵：TRS 非默认时按 TRS 合成，否则用 node.matrix（同 three.js 加载语义） */
export function localMatrixOf(node) {
  const t = node.getTranslation()
  const q = node.getRotation()
  const s = node.getScale()
  const m = mat4.create()
  const trsSet =
    t.some(v => v !== 0) ||
    s.some(v => v !== 1) ||
    q.some((v, i) => v !== QUAT_IDENTITY[i])
  if (trsSet) {
    mat4.fromRotationTranslationScale(m, q, t, s)
  } else {
    const gm = node.getMatrix()
    if (gm && gm.length === 16) mat4.copy(m, Float32Array.from(gm))
  }
  return m
}

/** 沿场景图自顶向下合成世界矩阵，返回 [{node, world}]（含每个节点的世界矩阵） */
export function walkWorld(children, parentMatrix = mat4.create()) {
  const out = []
  const visit = (node, parent) => {
    const exact = node.getExtras()?.u2tWorldMatrix
    const world = exact ? [...exact] : mat4.multiply(mat4.create(), parent, localMatrixOf(node))
    if (world.length !== 16 || !world.every(Number.isFinite)) throw new Error(`无效世界矩阵: ${node.getName()}`)
    out.push({ node, world })
    for (const child of node.listChildren()) visit(child, world)
  }
  for (const node of children) visit(node, parentMatrix)
  return out
}

/**
 * 归一化矩阵 N = T(offset) · S(s)：
 * 模型入库时把几何从原始坐标搬到「底面中心=原点、单位=米」的约定坐标系。
 * 实例在 scene.json 里的变换 T 满足 T·N = W（原世界矩阵），即 T = W·N⁻¹。
 */
export function normalizationMatrix(offset, s) {
  const m = mat4.create()
  mat4.translate(m, m, offset)
  mat4.scale(m, m, [s, s, s])
  return m
}

export function invert(m) {
  const result = mat4.invert(mat4.create(), m)
  if (!result) throw new Error('矩阵不可逆（零缩放）；应先烘焙几何')
  return result
}

/** Signed TRS decomposition. Returns null for shear or singular transforms. */
export function decomposeTRS(m) {
  if (m.length !== 16 || !m.every(Number.isFinite)) throw new Error('矩阵必须包含 16 个有限数字')
  if (Math.abs(m[3]) + Math.abs(m[7]) + Math.abs(m[11]) + Math.abs(m[15] - 1) > 1e-8) return null
  const s = [Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10])]
  if (Math.min(...s) < 1e-10) return null
  if (mat4.determinant(m) < 0) s[0] = -s[0]
  const r = mat3.create()
  for (let col = 0; col < 3; col++) for (let row = 0; row < 3; row++) r[col * 3 + row] = m[col * 4 + row] / s[col]
  const cols = [r.slice(0, 3), r.slice(3, 6), r.slice(6, 9)]
  if (Math.max(Math.abs(vec3.dot(cols[0], cols[1])), Math.abs(vec3.dot(cols[0], cols[2])), Math.abs(vec3.dot(cols[1], cols[2]))) > 1e-6) return null
  const q = quat.normalize(quat.create(), quat.fromMat3(quat.create(), r))
  return { t: [m[12], m[13], m[14]], q, s }
}

/** mat4 → scene.json 的 transform（position / rotation 欧拉角度 / scale） */
export function decomposeToTransform(m) {
  const parts = decomposeTRS(m)
  if (!parts) throw new Error('矩阵含剪切或零缩放，不能直接写入 TRS；需要烘焙几何')
  const { t, q, s } = parts
  const r4 = v => Math.round(v * 1e8) / 1e8
  return {
    position: [r4(t[0]), r4(t[1]), r4(t[2])],
    rotation: quatToEulerDegXYZ(q),
    scale: [r4(s[0]), r4(s[1]), r4(s[2])],
  }
}

/** 四元数 → XYZ 序欧拉角（度）。公式照 three.js Euler.setFromRotationMatrix('XYZ')，列主序下标一致 */
export function quatToEulerDegXYZ(q) {
  const m = mat4.fromQuat(mat4.create(), q)
  const y = Math.asin(clamp(m[8], -1, 1))
  let x, z
  if (Math.abs(m[8]) < 1 - 1e-12) {
    x = Math.atan2(-m[9], m[10])
    z = Math.atan2(-m[4], m[0])
  } else {
    x = Math.atan2(m[6], m[5])
    z = 0
  }
  const d = r => Math.round(((r * 180) / Math.PI) * 1e8) / 1e8
  return [d(x), d(y), d(z)]
}

/** 变换矩阵 → 位置 + 前向（glTF 相机看向 -Z），供生成 target */
export function posAndForward(m, forwardLen = 10) {
  const pos = [m[12], m[13], m[14]]
  const fwd = [-m[8], -m[9], -m[10]]
  const len = Math.hypot(...fwd) || 1
  const target = pos.map((p, i) => p + (fwd[i] / len) * forwardLen)
  return { pos, target }
}
