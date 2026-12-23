/**
 * Durable task store: one JSON document per profile, written atomically.
 * @module dsh-workday-schedule/store
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Current on-disk document version. */
const VERSION = 1

/** Tasks for this plugin, keyed by a stable plugin-local id. */
export class TaskStore {
  /** Serialises concurrent saves so an older snapshot can never overwrite a newer one. */
  #queue = Promise.resolve()

  /** @param {{dataDir: string}} options Wiring. */
  constructor(options) {
    this.path = join(options.dataDir, 'tasks.json')
    this.tasks = []
  }

  /** @returns {Promise<void>} */
  async load() {
    await mkdir(dirname(this.path), { recursive: true }).catch(() => {})
    try {
      const doc = JSON.parse(await readFile(this.path, 'utf8'))
      this.tasks = Array.isArray(doc?.tasks) ? doc.tasks : []
    } catch {
      this.tasks = []
    }
  }

  /** @returns {Promise<void>} */
  async save() {
    const run = this.#queue.then(() => this.#write())
    this.#queue = run.catch(() => {})
    return run
  }

  /** @returns {Promise<void>} */
  async #write() {
    await mkdir(dirname(this.path), { recursive: true }).catch(() => {})
    const payload = JSON.stringify({ version: VERSION, tasks: this.tasks }, null, 2)
    // randomUUID: two saves in the same millisecond must not share a temp file.
    const tmp = `${this.path}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(tmp, payload, 'utf8')
    // Windows refuses to replace a file another process momentarily holds open
    // (indexer / AV scan of a freshly written file) with EPERM/EACCES/EBUSY.
    // Retry with backoff so a transient lock never turns into a lost or failed save.
    let lastError
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await rename(tmp, this.path)
        return
      } catch (error) {
        lastError = error
        if (error?.code !== 'EPERM' && error?.code !== 'EACCES' && error?.code !== 'EBUSY') break
        if (attempt === 7) break
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
      }
    }
    await unlink(tmp).catch(() => {})
    throw lastError
  }

  /**
   * @param {Omit<any, 'id' | 'createdAt' | 'updatedAt'>} task New task fields.
   * @returns {any} Stored task.
   */
  add(task) {
    const now = Date.now()
    const stored = { id: `wds-${randomUUID()}`, createdAt: now, updatedAt: now, ...task }
    this.tasks.push(stored)
    return stored
  }

  /** @param {string} id Task id. @returns {any | undefined} */
  get(id) { return this.tasks.find(t => t.id === id) }

  /**
   * @param {string} id Task id.
   * @param {Record<string, unknown>} patch Fields to replace.
   * @returns {any | undefined} Updated task.
   */
  update(id, patch) {
    const task = this.get(id)
    if (task === undefined) return undefined
    Object.assign(task, patch, { updatedAt: Date.now() })
    return task
  }

  /** @param {string} id Task id. @returns {boolean} Whether a task was removed. */
  remove(id) {
    const before = this.tasks.length
    this.tasks = this.tasks.filter(t => t.id !== id)
    return this.tasks.length !== before
  }

  /**
   * Append one run report to a task, keeping a bounded history.
   *
   * Reports are written by the task itself through `workday_task_report`, so the record
   * of what happened comes from the run that did the work rather than from a guess here.
   * @param {string} id Task id.
   * @param {{at?: string, status?: string, summary: string, detail?: string}} report Report payload.
   * @param {number} keep Maximum reports retained per task.
   * @returns {any|undefined} The stored report, or undefined when the task is unknown.
   */
  addReport(id, report, keep = 50) {
    const task = this.get(id)
    if (task === undefined) return undefined
    const stored = {
      id: report.id ?? `r-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
      at: typeof report.at === 'string' && report.at !== '' ? report.at : new Date().toISOString(),
      status: typeof report.status === 'string' ? report.status : 'ok',
      summary: String(report.summary ?? '').slice(0, 500),
      detail: typeof report.detail === 'string' ? report.detail.slice(0, 4000) : undefined,
    }
    const reports = Array.isArray(task.reports) ? task.reports.slice() : []
    // Replace a report with the same identity so a retried call does not duplicate.
    const existing = reports.findIndex(entry => entry.id === stored.id)
    if (existing >= 0) reports.splice(existing, 1)
    reports.push(stored)
    this.update(id, { reports: reports.slice(-keep) })
    return stored
  }
}
