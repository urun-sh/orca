import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ompAcpProcessTreeIdle } from './acp-omp-process-tree'

const SUPERVISOR = ['/opt/orca/node', '-e', 'supervise()', '--', '/usr/local/bin/omp', 'acp']
const OMP = ['/usr/local/bin/omp', 'acp', '--plugin-dir', '/opt/orca/visuals']
const PY_KERNEL = ['/usr/bin/python3', '-u', '/tmp/omp-python-runner-1000/runner-3b4u.py']
const JS_KERNEL = ['/opt/bun', '__omp_worker_js_eval_process']

let proc: string
beforeEach(() => {
  proc = mkdtempSync(join(tmpdir(), 'orca-omp-proc-'))
})
afterEach(() => rmSync(proc, { recursive: true, force: true }))

/** A /proc entry with one thread whose children file lists `children`. */
function processAt(pid: number, argv: string[], children: number[] = []): void {
  mkdirSync(join(proc, String(pid), 'task', String(pid)), { recursive: true })
  writeFileSync(join(proc, String(pid), 'cmdline'), `${argv.join('\0')}\0`)
  writeFileSync(join(proc, String(pid), 'task', String(pid), 'children'), children.join(' '))
}

describe('ompAcpProcessTreeIdle', () => {
  it('is idle when the supervised agent runs nothing but its idle eval kernels', () => {
    processAt(10, SUPERVISOR, [11])
    processAt(11, OMP, [12, 13])
    processAt(12, PY_KERNEL)
    processAt(13, JS_KERNEL)

    expect(ompAcpProcessTreeIdle(10, proc)).toBe(true)
  })

  it('is busy while a tool the agent started still runs', () => {
    processAt(10, SUPERVISOR, [11])
    processAt(11, OMP, [12])
    processAt(12, ['/bin/bash', '-c', 'sleep 600'])

    expect(ompAcpProcessTreeIdle(10, proc)).toBe(false)
  })

  it('is busy while the eval kernel runs code of its own', () => {
    processAt(10, SUPERVISOR, [11])
    processAt(11, OMP, [12])
    processAt(12, PY_KERNEL, [13])
    processAt(13, ['/usr/bin/git', 'fetch'])

    expect(ompAcpProcessTreeIdle(10, proc)).toBe(false)
  })

  it('reads an agent Orca spawned directly, without a supervisor', () => {
    processAt(20, OMP)
    expect(ompAcpProcessTreeIdle(20, proc)).toBe(true)

    processAt(21, OMP, [22])
    processAt(22, ['/usr/bin/node', 'dev-server.js'])
    expect(ompAcpProcessTreeIdle(21, proc)).toBe(false)
  })

  it('cannot say for a process that is gone or a tree with no omp agent in it', () => {
    expect(ompAcpProcessTreeIdle(30, proc)).toBeNull()

    processAt(31, ['/usr/bin/claude', '--print'], [32])
    processAt(32, ['/bin/bash'])
    expect(ompAcpProcessTreeIdle(31, proc)).toBeNull()
  })

  it('cannot say when a live thread has no readable children list', () => {
    processAt(40, SUPERVISOR, [41])
    processAt(41, OMP)
    rmSync(join(proc, '41', 'task', '41', 'children'))

    expect(ompAcpProcessTreeIdle(40, proc)).toBeNull()
  })
})
