/**
 * 转换任务管理：内存 job 表 + 事件流（SSE 订阅日志行）。
 */
import { EventEmitter } from 'node:events'

const jobs = new Map()
let seq = 0

export function createJob(label = 'convert') {
  const id = `job-${++seq}-${Date.now().toString(36)}`
  const job = {
    id,
    label,
    status: 'running', // running | done | error
    log: [],
    result: null,
    error: null,
    startedAt: new Date().toISOString(),
    ee: new EventEmitter(),
  }
  jobs.set(id, job)
  return job
}

export function getJob(id) {
  return jobs.get(id) || null
}

export function jobLog(job, msg) {
  const line = { t: new Date().toISOString().slice(11, 19), msg: String(msg) }
  job.log.push(line)
  job.ee.emit('line', line)
}

export function jobFinish(job, { status, result = null, error = null }) {
  job.status = status
  job.result = result
  job.error = error
  job.finishedAt = new Date().toISOString()
  job.ee.emit('done')
}

export function listJobs() {
  return [...jobs.values()]
    .slice(-30)
    .reverse()
    .map(j => ({ id: j.id, label: j.label, status: j.status, startedAt: j.startedAt }))
}
