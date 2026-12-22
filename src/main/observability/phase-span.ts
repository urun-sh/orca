import { withSpan } from './tracer'

/** Names where wall time goes; git.exec spans started inside a phase become its children. */
export function withPhaseSpan<T>(name: string, run: () => Promise<T> | T): Promise<T> {
  return withSpan(
    name,
    async (span) => {
      const startedAt = performance.now()
      try {
        return await run()
      } finally {
        span.setAttribute('durationMs', Math.round(performance.now() - startedAt))
      }
    },
    { kind: 'orchestration' }
  )
}
