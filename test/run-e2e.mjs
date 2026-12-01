/**
 * 端到端测试：Blender 生成测试场景 GLB → runConvert 拆分入库 → 结构断言 → 幂等重跑 → HTTP 冒烟。
 * 运行：node test/run-e2e.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const importLocal = p => import(pathToFileURL(p).href)

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'u2t-e2e-'))
const fixtureGlb = join(tmp, 'fixture.glb')
const gscene = join(tmp, 'out', 'scenes')
const gobject = join(tmp, 'out', 'models')

const blenderExe = JSON.parse(readFileSync(join(projectRoot, 'config.json'), 'utf8')).blenderExe || 'blender'

const step = msg => console.log(`\n=== ${msg} ===`)
let failures = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`  PASS ${name}`)
  } catch (e) {
    failures++
    console.error(`  FAIL ${name}\n      ${e.message}`)
  }
}

// ---- 1. 生成测试场景 ----
step('Blender 生成测试场景')
console.log(`  独立测试目录：${tmp}`)
await new Promise((res, rej) => {
  const p = spawn(blenderExe, ['--background', '--python', join(projectRoot, 'test', 'make-fixture.py'), '--', fixtureGlb], { windowsHide: true })
  let out = ''
  p.stdout.on('data', d => (out += d))
  p.stderr.on('data', d => (out += d))
  p.on('exit', code => (code === 0 && existsSync(fixtureGlb) ? res() : rej(new Error(`blender 退出码 ${code}\n${out.split(/\r?\n/).slice(-15).join('\n')}`))))
})
console.log(`  fixture.glb ${(readFileSync(fixtureGlb).length / 1024).toFixed(1)} KB`)

// ---- 2. 拆分（走完整 runConvert，glb 模式） ----
step('runConvert 拆分')
const { createJob, jobLog } = await importLocal(join(projectRoot, 'src', 'jobs.js'))
const { runConvert } = await importLocal(join(projectRoot, 'src', 'pipeline', 'index.js'))
const job = createJob('e2e')
const result = await runConvert(job, {
  mode: 'glb',
  glbPath: fixtureGlb,
  gscene,
  gobject,
  rebuildIndex: false,
})
for (const l of job.log) console.log(`  [${l.t}] ${l.msg}`)

// ---- 3. 结构断言 ----
step('结构断言')
const modelDirs = readdirSync(gobject, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
console.log(`  模型文件夹：${modelDirs.join(', ')}`)

check('模型去重：椅子三实例只存一份（无 chair-2 等副本）', () => {
  assert.ok(modelDirs.includes('chair'), '缺 chair/')
  assert.equal(modelDirs.filter(m => m.startsWith('chair')).length, 1)
})
check('未链接复制的内容级去重：桌子两副本一个文件夹', () => {
  assert.ok(modelDirs.includes('table'))
  assert.equal(modelDirs.filter(m => m.startsWith('table')).length, 1)
})
check('独有物体各一个文件夹（lamp + 中文名退哈希）', () => {
  assert.ok(modelDirs.includes('lamp'))
  assert.equal(modelDirs.length, 4, `期望 4 个文件夹，实际 ${modelDirs.length}`)
})

const sceneDoc = JSON.parse(readFileSync(join(gscene, 'fixture', 'scene.json'), 'utf8'))
check('scene.json 结构（meta/environment/assets/cameras）', () => {
  assert.equal(sceneDoc.meta.id, 'fixture')
  assert.equal(sceneDoc.meta.unit, 'm')
  assert.ok(sceneDoc.environment.ground.size.length === 2)
  assert.ok(sceneDoc.cameras.length >= 1)
  assert.ok(sceneDoc.cameras[0].fov > 0 && sceneDoc.cameras[0].fov < 120)
})
check('实例引用：7 条 assets（3椅+2桌+1灯+1柜），ref 指向 models/<slug>', () => {
  assert.equal(sceneDoc.assets.length, 7)
  const refs = new Set(sceneDoc.assets.map(a => a.ref))
  assert.deepEqual([...refs].sort(), ['models/chair', 'models/lamp', 'models/table', `models/${modelDirs.find(m => m.startsWith('model-'))}`].sort())
})
check('asset id 唯一', () => {
  assert.equal(new Set(sceneDoc.assets.map(a => a.id)).size, 7)
})
check('view.json 存在且带 cameraId/grid', () => {
  const view = JSON.parse(readFileSync(join(gscene, 'fixture', 'threejs', 'view.json'), 'utf8'))
  assert.ok(view.cameraId)
  assert.equal(view.grid.enabled, true)
})
check('太阳光映射为 sunIntensity，点光计入警告', () => {
  assert.ok(sceneDoc.environment.sunIntensity > 0)
  assert.ok(result.warnings.some(w => w.includes('点光')))
})

const chairMeta = JSON.parse(readFileSync(join(gobject, 'chair', 'meta.json'), 'utf8'))
check('meta.json 字段齐全（dimensions/normalized/source）', () => {
  assert.equal(chairMeta.source.type, 'glb')
  assert.equal(chairMeta.source.file, 'model.glb')
  assert.equal(chairMeta.normalized.origin, 'base-center')
  for (const k of ['w', 'd', 'h']) assert.ok(chairMeta.dimensions[k] > 0, `${k} 应为正`)
})

// pivot 归一化：chair/model.glb 的场景包围盒底面中心 ≈ 原点
try {
  const { makeIO, sceneGraph, subtreeBounds } = await importLocal(join(projectRoot, 'src', 'pipeline', 'glb.js'))
  const io = makeIO()
  const doc = await io.read(join(gobject, 'chair', 'model.glb'))
  const scene = doc.getRoot().listScenes()[0]
  const b = subtreeBounds(sceneGraph(scene))
  assert.ok(Math.abs(b.min[1]) < 0.002, `底部 y=${b.min[1]}`)
  assert.ok(Math.abs((b.min[0] + b.max[0]) / 2) < 0.002 && Math.abs((b.min[2] + b.max[2]) / 2) < 0.002, `中心 x/z 偏移`)
  console.log('  PASS model.glb pivot 归一到 base-center')
} catch (e) {
  failures++
  console.error(`  FAIL model.glb pivot 归一到 base-center\n      ${e.message}`)
}
check('实例位置还原：三个椅子实例的 x 集合 ≈ {-1.1, 1.1, 0}，y ≈ 0', () => {
  const c = sceneDoc.assets.filter(a => a.ref === 'models/chair')
  assert.equal(c.length, 3)
  const xs = c.map(a => Math.round(a.transform.position[0] * 10) / 10).sort((a, b) => a - b)
  assert.deepEqual(xs, [-1.1, 0, 1.1], `实际 x：${xs}`)
  for (const a of c) assert.ok(Math.abs(a.transform.position[1]) < 0.05, `y=${a.transform.position[1]}`)
})

// ---- 4. 幂等重跑 ----
step('幂等重跑（内容一致应全部复用）')
const job2 = createJob('e2e-rerun')
const result2 = await runConvert(job2, { mode: 'glb', glbPath: fixtureGlb, gscene, gobject, rebuildIndex: false })
check('重跑：4 个模型全部复用，无新增文件夹', () => {
  assert.equal(result2.models.filter(m => m.reused).length, 4)
  assert.equal(readdirSync(gobject, { withFileTypes: true }).filter(d => d.isDirectory()).length, 4)
})
check('重跑：场景文件重新生成，引用不变', () => {
  const doc2 = JSON.parse(readFileSync(join(gscene, 'fixture', 'scene.json'), 'utf8'))
  assert.equal(doc2.assets.length, 7)
})

// ---- 5. HTTP 冒烟 ----
step('HTTP 服务冒烟')
await new Promise((res, rej) => {
  const srv = spawn(process.execPath, [join(projectRoot, 'src', 'server.js')], {
    env: { ...process.env, PORT: '8790' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let buf = ''
  srv.stdout.on('data', d => (buf += d))
  srv.stderr.on('data', d => (buf += d))
  const timeout = setTimeout(() => rej(new Error('服务器启动超时：' + buf)), 8000)
  const waitStart = setInterval(() => {
    if (buf.includes('8790')) {
      clearInterval(waitStart)
      clearTimeout(timeout)
      main()
    }
  }, 150)

  async function main() {
    try {
      const html = await (await fetch('http://127.0.0.1:8790/')).text()
      assert.ok(html.includes('Unity2ThreeJS'))
      console.log('  PASS GET / 首页')

      const bad = await fetch('http://127.0.0.1:8790/api/scan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath: 'X:/不存在' }),
      })
      assert.equal(bad.status, 500)
      console.log('  POST /api/scan 坏路径返回 500 ✓')

      const cfgRes = await (await fetch('http://127.0.0.1:8790/api/config')).json()
      console.log(`  GET /api/config 发现 ${cfgRes.unityExes.length} 个 Unity 编辑器 ✓`)

      const cv = await (await fetch('http://127.0.0.1:8790/api/convert', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'glb', glbPath: fixtureGlb, gscene, gobject }),
      })).json()
      assert.ok(cv.jobId)
      let jobInfo
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 200))
        jobInfo = await (await fetch(`http://127.0.0.1:8790/api/jobs/${cv.jobId}`)).json()
        if (jobInfo.status !== 'running') break
      }
      assert.equal(jobInfo.status, 'done', `HTTP 转换失败：${jobInfo.error}`)
      assert.equal(jobInfo.result.models.length, 4)
      console.log('  PASS HTTP 转换任务完成（4 模型）')
      res()
    } catch (e) {
      rej(e)
    } finally {
      srv.kill()
    }
  }
}).catch(e => {
  failures++
  console.error(`  FAIL HTTP 冒烟：${e.message}`)
})

// ---- 汇总 ----
console.log('')
if (failures) {
  console.error(`✗ ${failures} 项失败`)
  process.exit(1)
}
console.log('✓ 全部通过')
process.exit(0)
