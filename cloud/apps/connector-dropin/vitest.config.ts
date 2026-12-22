import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { name: 'connector-dropin', include: ['src/**/*.test.ts'], testTimeout: 15_000 }
})
