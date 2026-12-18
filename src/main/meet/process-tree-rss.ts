import { readdir, readFile } from 'node:fs/promises'

/** Resident memory of `pid` and every process under it, in MiB (Linux /proc; null elsewhere). */
export async function processTreeRssMib(pid: number): Promise<number | null> {
  let entries: string[]
  try {
    entries = (await readdir('/proc')).filter((name) => /^\d+$/.test(name))
  } catch {
    return null
  }
  const children = new Map<number, number[]>()
  const rssPages = new Map<number, number>()
  for (const entry of entries) {
    try {
      const stat = await readFile(`/proc/${entry}/stat`, 'utf8')
      // Fields after the parenthesised command: state ppid ... rss is field 24 overall.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const id = Number(entry)
      const parent = Number(fields[1])
      rssPages.set(id, Number(fields[21]))
      children.set(parent, [...(children.get(parent) ?? []), id])
    } catch {
      // The process ended while we read.
    }
  }
  let pages = 0
  const queue = [pid]
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    pages += rssPages.get(id) ?? 0
    queue.push(...(children.get(id) ?? []))
  }
  return Math.round((pages * 4096) / 2 ** 20)
}
