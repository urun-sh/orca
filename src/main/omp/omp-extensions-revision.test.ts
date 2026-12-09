import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ompExtensionsLaunches } from './omp-extensions-revision'

describe('omp extensions a chat launched with', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'omp-ext-'))
    await mkdir(join(dir, 'urun-live', 'src'), { recursive: true })
    await writeFile(join(dir, 'urun-live', 'src', 'config.ts'), 'v1')
    await utimes(join(dir, 'urun-live', 'src', 'config.ts'), 1_000, 1_000)
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('restarts a chat only once an extension file changed after its agent launched', async () => {
    const launches = ompExtensionsLaunches(dir)
    await launches.launched('chat')
    expect(await launches.changed('chat')).toBe(false)
    expect(launches.outdated('chat')).toBe(false)

    await writeFile(join(dir, 'urun-live', 'src', 'config.ts'), 'v2')
    await utimes(join(dir, 'urun-live', 'src', 'config.ts'), 2_000, 2_000)
    expect(await launches.changed('chat')).toBe(true)
    expect(launches.outdated('chat')).toBe(true)
    expect(await launches.changed('never-launched')).toBe(false)

    await launches.launched('chat')
    expect(await launches.changed('chat')).toBe(false)
    expect(launches.outdated('chat')).toBe(false)
    launches.dispose()
  })
})
