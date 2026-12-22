// omp loads its extensions (`<agent dir>/extensions`) once, when its agent starts, so a chat whose
// agent predates a change (factory-apply, an install) runs the old code until a new agent starts.
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { BoundedMap } from '../../shared/collections/bounded-map'

const REREAD_MS = 15_000

export function ompExtensionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.PI_CODING_AGENT_DIR || join(homedir(), '.omp', 'agent'), 'extensions')
}

/** The newest modification time of any file under `dir`; 0 when there is none. One call at a time:
 *  every filesystem call in this process shares a few threads, so a scan that queued a call per file
 *  held all the others behind it, for an hour on a network mount. */
async function readExtensionsRevision(dir: string): Promise<number> {
  let newest = 0
  const dirs = [dir]
  for (let next = dirs.pop(); next !== undefined; next = dirs.pop()) {
    const entries = await readdir(next, { withFileTypes: true }).catch(() => [])
    // An installed dependency tree is ~10k files; its own files (npm's lock, an install stamp) say
    // when it changed.
    const dependencies = basename(next) === 'node_modules'
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!dependencies) {
          dirs.push(join(next, entry.name))
        }
      } else if (entry.isFile()) {
        const info = await stat(join(next, entry.name)).catch(() => undefined)
        newest = Math.max(newest, info?.mtimeMs ?? 0)
      }
    }
  }
  return newest
}

/** The extensions revision each chat's running agent launched with, against the current one. */
export function ompExtensionsLaunches(dir: string = ompExtensionsDir()) {
  const launchedAt = new BoundedMap<string, number>({ maxEntries: 2_000 })
  let current = 0
  let timer: NodeJS.Timeout | undefined
  let scanning: Promise<number> | undefined
  let next: Promise<number> | undefined
  const scan = (): Promise<number> =>
    (scanning = readExtensionsRevision(dir)
      .then((revision) => (current = revision))
      .finally(() => (scanning = undefined)))
  // One scan at a time. A caller arriving mid-scan shares the next one, which sees what it may miss.
  const reread = (): Promise<number> => {
    if (next) {
      return next
    }
    if (!scanning) {
      return scan()
    }
    next = scanning.then(() => {
      next = undefined
      return scan()
    })
    return next
  }
  return {
    /** Before the agent starts, so a change while it loads only costs one more restart. */
    launched: async (sessionId: string): Promise<void> => {
      launchedAt.set(sessionId, await reread())
      // `outdated` reads no files, so the current revision is kept fresh off the send path.
      timer ??= setInterval(() => void reread(), REREAD_MS)
      timer.unref?.()
    },
    forget: (sessionId: string): void => {
      launchedAt.delete(sessionId)
    },
    /** No I/O: whether the last read saw a change since this chat's agent launched. */
    outdated: (sessionId: string): boolean => {
      const at = launchedAt.get(sessionId)
      return at !== undefined && current > at
    },
    /** Rereads the extensions, so a change since the last read counts. */
    changed: async (sessionId: string): Promise<boolean> => {
      const at = launchedAt.get(sessionId)
      return at !== undefined && (await reread()) > at
    },
    dispose: (): void => clearInterval(timer)
  }
}
