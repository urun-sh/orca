// omp loads its extensions (`<agent dir>/extensions`) once, when its agent starts, so a chat whose
// agent predates a change (factory-apply, an install) runs the old code until a new agent starts.
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BoundedMap } from '../../shared/collections/bounded-map'

const REREAD_MS = 15_000

export function ompExtensionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.PI_CODING_AGENT_DIR || join(homedir(), '.omp', 'agent'), 'extensions')
}

/** The newest modification time of any file under `dir`; 0 when there is none. */
async function readExtensionsRevision(dir: string): Promise<number> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
  const times = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) =>
        stat(join(entry.parentPath, entry.name)).then(
          (info) => info.mtimeMs,
          () => 0
        )
      )
  )
  return times.reduce((newest, time) => Math.max(newest, time), 0)
}

/** The extensions revision each chat's running agent launched with, against the current one. */
export function ompExtensionsLaunches(dir: string = ompExtensionsDir()) {
  const launchedAt = new BoundedMap<string, number>({ maxEntries: 2_000 })
  let current = 0
  let timer: NodeJS.Timeout | undefined
  const reread = async (): Promise<number> => (current = await readExtensionsRevision(dir))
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
