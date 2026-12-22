import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ompExtensionsLaunches } from './omp-extensions-revision'

const reads = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      reads.paths.push(String(args[0]))
      return actual.readdir(...args)
    }) as typeof actual.readdir
  }
})

describe('omp extensions a chat launched with', () => {
  let dir: string
  const put = async (path: string[], mtime: number): Promise<void> => {
    await mkdir(join(dir, ...path.slice(0, -1)), { recursive: true })
    await writeFile(join(dir, ...path), String(mtime))
    await utimes(join(dir, ...path), mtime, mtime)
  }
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'omp-ext-'))
    await put(['urun-live', 'src', 'config.ts'], 1_000)
    reads.paths = []
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('restarts a chat only once an extension file changed after its agent launched', async () => {
    const launches = ompExtensionsLaunches(dir)
    await launches.launched('chat')
    expect(await launches.changed('chat')).toBe(false)
    expect(launches.outdated('chat')).toBe(false)

    await put(['urun-live', 'src', 'config.ts'], 2_000)
    expect(await launches.changed('chat')).toBe(true)
    expect(launches.outdated('chat')).toBe(true)
    expect(await launches.changed('never-launched')).toBe(false)

    await launches.launched('chat')
    expect(await launches.changed('chat')).toBe(false)
    expect(launches.outdated('chat')).toBe(false)
    launches.dispose()
  })

  it("reads a dependency tree's own files, not the packages inside it", async () => {
    await put(['urun-live', 'node_modules', '.package-lock.json'], 1_000)
    await put(['urun-live', 'node_modules', 'werift', 'lib', 'index.js'], 1_000)
    const launches = ompExtensionsLaunches(dir)
    await launches.launched('chat')

    await put(['urun-live', 'node_modules', 'werift', 'lib', 'index.js'], 2_000)
    expect(await launches.changed('chat')).toBe(false)
    expect(reads.paths).not.toContain(join(dir, 'urun-live', 'node_modules', 'werift'))

    // An install rewrites the tree's own lock.
    await put(['urun-live', 'node_modules', '.package-lock.json'], 3_000)
    expect(await launches.changed('chat')).toBe(true)
    launches.dispose()
  })

  it('runs one scan at a time however many chats ask', async () => {
    const launches = ompExtensionsLaunches(dir)
    await launches.launched('chat')
    reads.paths = []

    await Promise.all(Array.from({ length: 20 }, () => launches.changed('chat')))
    // The first caller's scan, and one more that the other nineteen share.
    expect(reads.paths.filter((path) => path === dir)).toHaveLength(2)
    launches.dispose()
  })
})
