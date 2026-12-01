/**
 * 转换总装：Unity 工程（或直接 GLB）→ Gscene/<场景名>/{scene.json, threejs/view.json}
 *                              + Gobject/<物体>/{model.glb, meta.json}
 * 可选收尾：检测输出目标即 3D-Layout 时重建其索引（gen-manifest.mjs）。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile, mkdtemp, readFile } from 'node:fs/promises'
import { join, resolve, basename, dirname, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { makeIO } from './glb.js'
import { splitScene } from './split.js'
import { jobLog } from '../jobs.js'
import {
  ensureExporter,
  pickUnityExe,
  runUnityExport,
  loadConfig,
} from './unityProject.js'

/**
 * @param {import('../jobs.js').Job} job
 * @param {object} p 参数
 * p.mode: 'unity' | 'glb'
 * unity: { projectPath, sceneRel, gscene, gobject, rebuildIndex?, unitScale? }
 * glb:   { glbPath, gscene, gobject, sceneName?, rebuildIndex?, unitScale? }
 */
export async function runConvert(job, p) {
  const log = msg => jobLog(job, msg)
  const gscene = resolve(p.gscene)
  const gobject = resolve(p.gobject)
  // 输出目录守卫：两处相同会把模型文件夹混进场景列表；互相嵌套也会互相污染
  if (gscene === gobject) {
    throw new Error(`Gscene 与 Gobject 不能是同一个目录：${gscene}（场景输出应指向 scenes/，物体库应指向 assets/models/）`)
  }
  const g2s = relative(gobject, gscene)
  const s2g = relative(gscene, gobject)
  const nested = dir => !dir.startsWith('..') && !isAbsolute(dir) && dir !== ''
  if (nested(g2s) || nested(s2g)) {
    log(`警告：Gscene 与 Gobject 存在嵌套（${gscene} / ${gobject}），输出会互相混杂`)
  }
  await mkdir(gscene, { recursive: true })
  await mkdir(gobject, { recursive: true })

  const workdir = await mkdtemp(join(tmpdir(), 'u2t-'))
  let glbPath
  let sidecar = null
  let sceneName = p.sceneName

  if (p.mode === 'unity') {
    const projectPath = resolve(p.projectPath)
    log(`Unity 工程：${projectPath}`)
    log(`场景：${p.sceneRel}`)
    const picked = pickUnityExe(projectPath, loadConfig())
    log(`Unity 编辑器：${picked.exe}（工程要求 ${picked.projectVersion ?? '?'}，${picked.matched ? '版本匹配' : '未精确匹配，注意兼容性'}）`)
    const injected = ensureExporter(projectPath)
    log(injected ? '已注入导出器 Assets/Editor/Unity2ThreeJS/Exporter.cs' : '导出器已存在，跳过注入')
    log('Unity batchmode 导出中（首次打开工程可能需要数分钟）…')
    const out = await runUnityExport({
      unityExe: picked.exe,
      projectPath,
      sceneRel: p.sceneRel,
      outDir: workdir,
      onLog: log,
    })
    glbPath = out.glb
    sidecar = JSON.parse(await readFile(out.sidecar, 'utf8'))
    sceneName = sceneName || basename(p.sceneRel).replace(/\.unity$/i, '')
    log('Unity 导出完成')
  } else {
    glbPath = resolve(p.glbPath)
    if (!existsSync(glbPath)) throw new Error(`GLB 不存在：${glbPath}`)
    sceneName = sceneName || basename(glbPath).replace(/\.glb$/i, '')
    const sidecarPath = join(dirname(glbPath), 'sidecar.json')
    if (existsSync(sidecarPath)) {
      sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'))
      log('发现同目录 sidecar.json，按 Unity 标记分组')
    }
  }

  log(`开始拆分：${basename(glbPath)}（场景名：${sceneName}）`)
  const io = makeIO()
  const split = await splitScene({
    io,
    glbPath,
    sidecar,
    gobjectDir: gobject,
    sceneName,
    unitScale: p.unitScale ?? 1,
    onLog: log,
  })

  // 场景文件夹：Gscene/<场景名>/{scene.json, threejs/view.json}
  const sceneDir = join(gscene, split.sceneSlug)
  await mkdir(join(sceneDir, 'threejs'), { recursive: true })
  await writeFile(join(sceneDir, 'scene.json'), JSON.stringify(split.sceneDoc, null, 2) + '\n', 'utf8')
  await writeFile(join(sceneDir, 'threejs', 'view.json'), JSON.stringify(split.viewDoc, null, 2) + '\n', 'utf8')
  log(`场景已写出：${sceneDir}`)

  const totalInstances = split.models.reduce((s, m) => s + m.instances, 0)
  log(`完成：${split.models.length} 个物体（去重后），${totalInstances} 个实例引用`)

  // 可选：目标就是 3D-Layout 时重建索引（manifest.json + scenes/index.json）
  let indexRebuilt = false
  if (p.rebuildIndex) {
    const layoutRoot = tryDetect3dLayout(gscene, gobject)
    if (layoutRoot) {
      const genScript = join(layoutRoot, 'src', 'scripts', 'gen-manifest.mjs')
      if (existsSync(genScript)) {
        log(`检测到 3D-Layout（${layoutRoot}），重建索引…`)
        await new Promise((res, rej) => {
          const child = spawn(process.execPath, [genScript], { cwd: layoutRoot, windowsHide: true })
          child.on('exit', code => (code === 0 ? res() : rej(new Error(`gen-manifest 退出码 ${code}`))))
          child.on('error', rej)
        })
        indexRebuilt = true
        log('索引已重建，3D-Layout 启动即可见')
      }
    } else {
      log('未检测到 3D-Layout 目录结构，跳过索引重建')
    }
  }

  return {
    sceneSlug: split.sceneSlug,
    sceneDir,
    models: split.models,
    warnings: split.warnings,
    sceneDoc: split.sceneDoc,
    indexRebuilt,
  }
}

/** 3D-Layout 识别：Gscene 上级 = 根，且根下有 src/scripts/gen-manifest.mjs、Gobject = 根/assets/models */
function tryDetect3dLayout(gscene, gobject) {
  const root = dirname(resolve(gscene))
  const marker = join(root, 'src', 'scripts', 'gen-manifest.mjs')
  const modelsDir = join(root, 'assets', 'models')
  if (existsSync(marker) && resolve(gobject) === resolve(modelsDir)) return root
  return null
}
