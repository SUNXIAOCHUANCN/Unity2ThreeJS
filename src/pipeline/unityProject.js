/**
 * Unity 工程操作：编辑器探测、场景扫描、导出器注入、batchmode 导出。
 * 导出器为免第三方依赖的 C#（unity/Exporter.cs），注入到目标工程 Assets/Editor/ 下。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../..', import.meta.url))
export const EXPORTER_CS = join(projectRoot, 'unity', 'Exporter.cs')

/** 默认 Unity Hub 编辑器根目录（含 E:/Unity Editer，本机实际安装处） */
export const DEFAULT_HUB_DIRS = [
  'C:/Program Files/Unity/Hub/Editor',
  'D:/Unity/Hub/Editor',
  'E:/Unity/Hub/Editor',
  'E:/Unity Editer',
]

export function loadConfig() {
  const p = join(projectRoot, 'config.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return {}
  }
}

/** 列出本机所有 Unity 编辑器 [{version, exe}] */
export function listUnityExes(cfg = loadConfig()) {
  const dirs = [...(cfg.unityHubPaths || []), ...DEFAULT_HUB_DIRS]
  const out = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const exe = join(dir, entry.name, 'Editor', 'Unity.exe')
      if (existsSync(exe)) out.push({ version: entry.name, exe })
    }
  }
  // 配置里直接指定的优先
  if (cfg.unityExe && existsSync(cfg.unityExe)) out.unshift({ version: '(config)', exe: cfg.unityExe })
  return out
}

/** 读工程 Unity 版本（ProjectSettings/ProjectVersion.txt） */
export function readProjectVersion(projectPath) {
  const f = join(projectPath, 'ProjectSettings', 'ProjectVersion.txt')
  if (!existsSync(f)) return null
  const m = readFileSync(f, 'utf8').match(/m_EditorVersion:\s*(.+)/)
  return m ? m[1].trim() : null
}

/** 版本比较：a 与 b 的 major.minor 是否一致 */
function sameMinor(a, b) {
  const pa = a.split('.')
  const pb = b.split('.')
  return pa[0] === pb[0] && pa[1] === pb[1]
}

/** 为工程挑编辑器：优先 major.minor 匹配，其次配置项，否则第一个 */
export function pickUnityExe(projectPath, cfg = loadConfig()) {
  const exes = listUnityExes(cfg)
  if (!exes.length) throw new Error('未找到 Unity 编辑器，请在 config.json 配置 unityExe 或 unityHubPaths')
  const want = readProjectVersion(projectPath)
  if (want) {
    const hit = exes.find(e => sameMinor(e.version, want))
    if (hit) return { ...hit, projectVersion: want, matched: true }
  }
  return { ...exes[0], projectVersion: want, matched: false }
}

/** 递归扫描 Assets 下的场景文件（相对路径，如 Assets/Scenes/SampleScene.unity） */
export function listUnityScenes(projectPath) {
  const assets = join(projectPath, 'Assets')
  if (!existsSync(assets)) throw new Error(`不是 Unity 工程目录（缺 Assets/）：${projectPath}`)
  const out = []
  const walk = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.unity')) out.push(p.slice(projectPath.length + 1).replaceAll('\\', '/'))
    }
  }
  walk(assets)
  return out.sort()
}

/** 幂等注入 C# 导出器到目标工程；返回是否新写入 */
export function ensureExporter(projectPath) {
  let changed = false
  for (const name of ['Exporter.cs', 'DecodeNormal.shader']) {
    const dst = join(projectPath, 'Assets', 'Editor', 'Unity2ThreeJS', name)
    const src = readFileSync(join(projectRoot, 'unity', name), 'utf8')
    if (existsSync(dst) && readFileSync(dst, 'utf8') === src) continue
    mkdirSync(join(dst, '..'), { recursive: true })
    writeFileSync(dst, src, 'utf8')
    changed = true
  }
  return changed
}

/** 运行 batchmode 导出；成功后 outDir 下应有 scene.glb + sidecar.json */
export function runUnityExport({ unityExe, projectPath, sceneRel, outDir, timeoutMs = 15 * 60_000, onLog = () => {} }) {
  return new Promise((resolveP, rejectP) => {
    const logFile = join(outDir, 'unity-editor.log')
    const args = [
      '-batchmode',
      '-quit',
      '-logFile', logFile,
      '-projectPath', resolve(projectPath),
      '-executeMethod', 'Unity2ThreeExport.Run',
      '--u2t-scene', sceneRel,
      '--u2t-out', resolve(outDir),
    ]
    onLog(`启动 Unity：${unityExe}`)
    onLog(args.join(' '))
    const child = spawn(unityExe, args, { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      rejectP(new Error(`Unity 导出超时（>${Math.round(timeoutMs / 60000)} 分钟），日志：${logFile}`))
    }, timeoutMs)
    child.on('error', err => {
      clearTimeout(timer)
      rejectP(err)
    })
    child.on('exit', code => {
      clearTimeout(timer)
      const glb = join(outDir, 'scene.glb')
      const sidecar = join(outDir, 'sidecar.json')
      if (code === 0 && existsSync(glb) && existsSync(sidecar)) {
        resolveP({ glb, sidecar })
      } else {
        let tail = ''
        try {
          tail = readFileSync(logFile, 'utf8').split(/\r?\n/).slice(-30).join('\n')
        } catch {}
        rejectP(new Error(`Unity 导出失败（exit ${code}）。编辑器日志尾部：\n${tail}`))
      }
    })
  })
}
