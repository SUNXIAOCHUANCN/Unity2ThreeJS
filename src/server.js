/**
 * Unity2ThreeJS Web 服务器：静态首页 + JSON API + SSE 任务日志。
 * 本地工具，仅监听 127.0.0.1。
 *
 * API：
 *   GET  /api/config                     → { unityExes, port }
 *   POST /api/scan   { projectPath }     → { projectVersion, unityExe, matched, scenes[] }
 *   POST /api/convert {…}                → { jobId }
 *   GET  /api/jobs/:id                   → { status, log[], result, error }
 *   GET  /api/jobs/:id/events            → SSE 日志流
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJob, getJob, listJobs, jobFinish } from './jobs.js'
import { runConvert } from './pipeline/index.js'
import { loadConfig, listUnityExes, pickUnityExe, listUnityScenes } from './pipeline/unityProject.js'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const cfg = loadConfig()
const PORT = Number(process.env.PORT) || cfg.port || 8765

const json = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

const readBody = req =>
  new Promise((resolve, reject) => {
    let buf = ''
    req.on('data', c => {
      buf += c
      if (buf.length > 1e6) reject(new Error('body 过大'))
    })
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {})
      } catch (e) {
        reject(new Error('JSON 解析失败'))
      }
    })
    req.on('error', reject)
  })

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  try {
    // ---- 静态首页 ----
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = await readFile(join(projectRoot, 'public', 'index.html'), 'utf8')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }

    // ---- API ----
    if (url.pathname === '/api/config' && req.method === 'GET') {
      return json(res, 200, { unityExes: listUnityExes(cfg) })
    }

    if (url.pathname === '/api/scan' && req.method === 'POST') {
      const { projectPath } = await readBody(req)
      if (!projectPath) return json(res, 400, { error: '缺少 projectPath' })
      const scenes = listUnityScenes(projectPath)
      let picked = null
      try {
        picked = pickUnityExe(projectPath, cfg)
      } catch (e) {
        // 没有编辑器也把场景列表给出去
      }
      return json(res, 200, {
        scenes,
        projectVersion: picked?.projectVersion ?? null,
        unityExe: picked?.exe ?? null,
        matched: picked?.matched ?? false,
      })
    }

    if (url.pathname === '/api/convert' && req.method === 'POST') {
      const p = await readBody(req)
      const required = p.mode === 'unity' ? ['projectPath', 'sceneRel', 'gscene', 'gobject'] : ['glbPath', 'gscene', 'gobject']
      const missing = required.filter(k => !p[k])
      if (missing.length) return json(res, 400, { error: `缺少参数：${missing.join(', ')}` })
      if (p.mode !== 'unity' && p.mode !== 'glb') return json(res, 400, { error: 'mode 必须是 unity 或 glb' })

      const job = createJob(`${p.mode}:${p.sceneRel || p.glbPath}`)
      json(res, 200, { jobId: job.id })
      // 转换在后台跑；日志经 SSE 推给前端
      runConvert(job, p)
        .then(result => jobFinish(job, { status: 'done', result }))
        .catch(err => {
          jobFinish(job, { status: 'error', error: err?.stack || String(err) })
        })
      return
    }

    const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)(\/events)?$/)
    if (jobMatch) {
      const job = getJob(jobMatch[1])
      if (!job) return json(res, 404, { error: 'job 不存在' })

      if (jobMatch[2]) {
        // SSE 日志流
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
        for (const line of job.log) send(line)
        if (job.status !== 'running') send({ done: true, status: job.status })
        else {
          const onLine = line => send(line)
          const onDone = () => {
            job.ee.removeListener('line', onLine)
            job.ee.removeListener('done', onDone)
            send({ done: true, status: job.status })
            res.end()
          }
          job.ee.on('line', onLine)
          job.ee.on('done', onDone)
          req.on('close', () => {
            job.ee.removeListener('line', onLine)
            job.ee.removeListener('done', onDone)
          })
        }
        return
      }
      return json(res, 200, {
        id: job.id,
        status: job.status,
        log: job.log,
        result: job.result,
        error: job.error,
      })
    }

    if (url.pathname === '/api/jobs' && req.method === 'GET') return json(res, 200, { jobs: listJobs() })

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('not found')
  } catch (err) {
    json(res, 500, { error: err?.message || String(err) })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Unity2ThreeJS 已启动：http://127.0.0.1:${PORT}`)
})
