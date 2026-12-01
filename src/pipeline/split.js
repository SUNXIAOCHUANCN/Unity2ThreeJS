/**
 * 核心拆分器：一个整场景 GLB → 物体文件夹（Gobject/<slug>/{model.glb, meta.json}）
 *                            + 场景文档（scene.json 数据 + view.json 数据）。
 *
 * 两种分组模式：
 *  - unity：节点 extras.u2tModel（prefab GUID/路径 key）精确分组，u2tRoot 为定义子树；
 *  - glb：子树签名包含内部 TRS，仅排除根摆放和名字。
 *
 * 提取后移除定义根摆放，保留子节点 TRS。T = U·W·N⁻¹，U 为单位换算。
 * 不能表示为 TRS 的世界线性变换先烘焙进静态几何，再保留实例平移。
 */
import { existsSync } from 'node:fs'
import { mkdir, copyFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { mat4 } from 'gl-matrix'
import { prune } from '@gltf-transform/functions'
import {
  loadDeduped,
  sceneGraph,
  makeSignature,
  modelRootCandidates,
  extractSubtree,
  subtreeBounds,
  collectSceneSemantics,
  bakeSubtree,
} from './glb.js'
import { invert, normalizationMatrix, decomposeToTransform, decomposeTRS } from '../util/mat.js'
import { slugify, uniqueSlug, sha1File } from './slug.js'
import { buildModelMeta, buildSceneDoc, buildViewDoc } from './meta.js'

const r4 = v => Math.round(v * 1e4) / 1e4

/** 收集节点自身+后代集合 */
function descendantSet(root) {
  const set = new Set([root])
  const visit = n => {
    for (const c of n.listChildren()) {
      set.add(c)
      visit(c)
    }
  }
  visit(root)
  return set
}

/**
 * @param {object} p
 * @param {import('@gltf-transform/core').NodeIO} p.io
 * @param {string} p.glbPath 整场景 GLB
 * @param {object|null} p.sidecar Unity 导出的 sidecar.json（null = glb 通用模式）
 * @param {string} p.gobjectDir 物体输出根目录（Gobject）
 * @param {string} p.sceneName 场景显示名（默认取文件名）
 * @param {number} p.unitScale 入库单位换算（默认 1；Unity 单位=米）
 * @param {(msg:string)=>void} p.onLog
 */
export async function splitScene({ io, glbPath, sidecar, gobjectDir, sceneName, unitScale = 1, onLog = () => {} }) {
  if (!Number.isFinite(unitScale) || unitScale <= 0) throw new Error("unitScale 必须是正有限数")
  const warnings = []
  const doc = await loadDeduped(io, glbPath)
  const root = doc.getRoot()
  const scene = root.listScenes()[0]
  if (!scene) throw new Error('GLB 中没有场景')

  const entries = sceneGraph(scene)
  const worldOf = new Map(entries.map(e => [e.node, e.world]))

  // ---- 分组：得到 [{ key, name, defRoot, instanceNodes }] ----
  const groups = new Map() // key -> group
  const unityMode = sidecar?.format === 'unity2three'
  // 注意：UV 的 v 翻转在 C# 导出器 ExportMesh 里做（mesh.uv 原地翻 v），
  // Node 侧不要再翻，否则双重翻转等于没翻。

  const ensureGroup = (key, name, defRoot) => {
    if (!groups.has(key)) groups.set(key, { key, name, defRoot: null, instances: [] })
    const g = groups.get(key)
    if (name) g.name = g.name || name
    if (defRoot) g.defRoot = g.defRoot || defRoot
    return g
  }

  if (unityMode) {
    for (const { node } of entries) {
      const ex = node.getExtras() || {}
      if (!ex.u2tModel) continue
      const g = ensureGroup(ex.u2tModel, ex.u2tName || node.getName(), ex.u2tRoot ? node : null)
      if (!ex.u2tRoot) g.instances.push(node)
    }
  }
  // 通用模式（或 unity 模式里漏标的带 mesh 顶层节点）：子树签名分组
  const marked = new Set()
  for (const g of groups.values()) {
    if (g.defRoot) descendantSet(g.defRoot).forEach(n => marked.add(n))
    g.instances.forEach(n => descendantSet(n).forEach(n2 => marked.add(n2)))
  }
  const sigGroups = new Map()
  for (const cand of modelRootCandidates(scene)) {
    if (marked.has(cand)) continue
    const sig = 'sig:' + makeSignature(cand, doc)
    if (!sigGroups.has(sig)) sigGroups.set(sig, { key: sig, name: cand.getName(), defRoot: cand, instances: [] })
    sigGroups.get(sig).instances.push(cand)
  }
  for (const g of sigGroups.values()) groups.set(g.key, g)

  const completeGroups = [...groups.values()].filter(g => g.defRoot && g.instances.length)
  if (groups.size !== completeGroups.length) {
    warnings.push(`${groups.size - completeGroups.length} 个分组缺少定义子树或实例，已跳过`)
  }

  // TRS cannot carry shear or singular scale. Share a baked variant per exact linear transform.
  const modelGroups = []
  for (const g of completeGroups) {
    const variants = new Map()
    for (const node of g.instances) {
      const W = worldOf.get(node)
      const bake = decomposeTRS(W) ? null : [...W]
      if (bake) { bake[12] = 0; bake[13] = 0; bake[14] = 0 }
      const key = bake ? JSON.stringify(bake) : 'trs'
      if (!variants.has(key)) variants.set(key, { ...g, instances: [], bake })
      variants.get(key).instances.push(node)
    }
    modelGroups.push(...variants.values())
  }
  const U = mat4.fromScaling(mat4.create(), [unitScale, unitScale, unitScale])

  // ---- 逐模型：提取、归一化、入库、实例补偿 ----
  await mkdir(gobjectDir, { recursive: true })
  const takenSlugs = new Set()
  const models = []
  const assets = []
  let sceneBounds = null
  const mergeInto = (min, max) => {
    if (!sceneBounds) sceneBounds = { min: [...min], max: [...max] }
    else {
      for (let i = 0; i < 3; i++) {
        sceneBounds.min[i] = Math.min(sceneBounds.min[i], min[i])
        sceneBounds.max[i] = Math.max(sceneBounds.max[i], max[i])
      }
    }
  }

  for (const g of modelGroups) {
    const defName = g.name || g.defRoot.getName() || 'model'
    let slug = uniqueSlug(slugify(defName, 'model'), takenSlugs)

    // Canonical model coordinates exclude only the root placement, never child TRS.
    const { doc: sub, node: defInSub } = await extractSubtree(doc, g.defRoot)
    defInSub.setTranslation([0, 0, 0]).setRotation([0, 0, 0, 1]).setScale([1, 1, 1])
    if (g.bake) {
      bakeSubtree(sub, defInSub, g.bake)
      await sub.transform(prune({ keepLeaves: true }))
      warnings.push(`模型 ${defName} 的剪切/零缩放已烘焙进独立几何`)
    }
    const bounds = subtreeBounds(sceneGraph(sub.getRoot().listScenes()[0]))
    if (!bounds) {
      warnings.push(`模型 ${defName} 没有可计量的网格，跳过`)
      continue
    }
    const offset = [
      -((bounds.min[0] + bounds.max[0]) / 2) * unitScale,
      -bounds.min[1] * unitScale,
      -((bounds.min[2] + bounds.max[2]) / 2) * unitScale,
    ]
    const N = normalizationMatrix(offset, unitScale)
    const pn = sub.createNode('_normalized').setTranslation(offset).setScale([unitScale, unitScale, unitScale])
    const subScene = sub.getRoot().listScenes()[0]
    pn.addChild(defInSub)
    subScene.addChild(pn)

    // 先写临时文件再决定落位（幂等：内容一致则复用已有文件夹）
    const tmpGlb = glbPath + `.${slug}.tmp.glb`
    await io.write(tmpGlb, sub)
    const candHash = sha1File(tmpGlb)
    let reused = false
    const baseSlug = slug
    let targetDir = join(gobjectDir, slug)
    // Never overwrite a different historical model, including suffixed directories.
    while (existsSync(join(targetDir, 'model.glb'))) {
      if (sha1File(join(targetDir, 'model.glb')) === candHash) {
        reused = true
        break
      }
      slug = uniqueSlug(baseSlug, takenSlugs)
      targetDir = join(gobjectDir, slug)
    }
    if (!reused) {
      await mkdir(targetDir, { recursive: true })
      await copyFile(tmpGlb, join(targetDir, 'model.glb'))
    }
    await rm(tmpGlb, { force: true })
    if (!reused) {
      const dims = [
        (bounds.max[0] - bounds.min[0]) * unitScale,
        (bounds.max[1] - bounds.min[1]) * unitScale,
        (bounds.max[2] - bounds.min[2]) * unitScale,
      ]
      const meta = buildModelMeta({ slug, name: defName, dims, unitScale })
      await writeFile(join(targetDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
    }

    // T * N * canonicalGeometry = U * W * sourceGeometry.
    const Ninv = invert(N)
    let instCount = 0
    for (const node of g.instances) {
      const W = [...worldOf.get(node)]
      if (g.bake) {
        const t = W.slice(12, 15)
        mat4.identity(W)
        W[12] = t[0]; W[13] = t[1]; W[14] = t[2]
      }
      const UW = mat4.multiply(mat4.create(), U, W)
      const T = mat4.multiply(mat4.create(), UW, Ninv)
      // Bounds of actual instances, not origin-only definition roots.
      const corners = []
      for (let k = 0; k < 8; k++) {
        const p = [0, 1, 2].map(i => bounds[k & (1 << i) ? 'max' : 'min'][i])
        const out = [0, 0, 0]
        for (let i = 0; i < 3; i++) out[i] = UW[i] * p[0] + UW[4 + i] * p[1] + UW[8 + i] * p[2] + UW[12 + i]
        corners.push(out)
      }
      mergeInto([0, 1, 2].map(i => Math.min(...corners.map(p => p[i]))), [0, 1, 2].map(i => Math.max(...corners.map(p => p[i]))))
      instCount++
      const ex = node.getExtras() || {}
      assets.push({
        id: `${slug}-${instCount}`,
        ref: `models/${slug}`,
        name: ex.u2tName || node.getName() || defName,
        transform: decomposeToTransform(T),
      })
    }
    models.push({ slug, name: defName, dir: targetDir, instances: instCount, reused })
    onLog(`模型 ${slug}（${defName}）：${instCount} 个实例${reused ? '，复用已有' : ''}`)
  }

  // ---- 相机 / 灯光 / 环境 ----
  let cameras = []
  const environment = {}
  if (unityMode) {
    cameras = (sidecar.cameras || []).map((c, i) => ({
      id: slugify(c.name, 'camera') + (i ? `-${i + 1}` : ''),
      position: c.position.map(v => v * unitScale),
      target: c.target.map(v => v * unitScale),
      fov: c.fov,
    }))
    if (sidecar.sun) {
      environment.sunIntensity = sidecar.sun.intensity
    }
    for (const w of sidecar.warnings || []) warnings.push(`Unity: ${w}`)
  } else {
    const sem = collectSceneSemantics(entries)
    cameras = sem.cameras.map((c, i) => ({ ...c, id: c.id || `camera-${i + 1}` }))
    cameras = cameras.map(c => ({ ...c, position: c.position.map(v => v * unitScale), target: c.target.map(v => v * unitScale) }))
    const dir = sem.lights.find(l => l.type === 'directional')
    // Blender 导出器把太阳光强按光度学转 lux（W/m² × 683），折回 three.js 量纲并夹到合理区间
    if (dir) environment.sunIntensity = Math.min(8, Math.max(0.1, r4((dir.intensity / 683000) * 1.6)))
    const other = sem.lights.filter(l => l.type !== 'directional').length
    if (other) warnings.push(`${other} 个点光/聚光未导出（view.json 暂无对应字段）`)
  }

  const sceneSlug = slugify(sceneName || 'scene', 'scene')
  const sceneDoc = buildSceneDoc({ sceneSlug, sceneName: sceneName || sceneSlug, assets, cameras, environment, sceneBounds })
  const viewDoc = buildViewDoc({ cameras })

  return { sceneSlug, sceneName: sceneName || sceneSlug, sceneDoc, viewDoc, models, warnings, sceneBounds }
}
