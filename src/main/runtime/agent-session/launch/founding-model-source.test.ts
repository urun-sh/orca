import { describe, expect, it } from 'vitest'
import { markFoundingModelPinned, modelSourceEnvironment } from './founding-model-source'

describe('founding model source', () => {
  it('pins the founding launch of a chat whose configured model it runs on', () => {
    markFoundingModelPinned('chat-pinned', 'model-a')
    expect(modelSourceEnvironment('chat-pinned', 'model-a')).toEqual({
      ORCA_ACP_MODEL_SOURCE: 'pin'
    })
  })

  it('never pins a chat that was not marked', () => {
    expect(modelSourceEnvironment('chat-unmarked', 'model-a')).toEqual({})
  })

  it('never pins a model the owner picked after the configured one', () => {
    markFoundingModelPinned('chat-picked', 'model-a')
    expect(modelSourceEnvironment('chat-picked', 'model-b')).toEqual({})
  })

  it('never pins a resume, which launches without a model', () => {
    markFoundingModelPinned('chat-resumed', 'model-a')
    expect(modelSourceEnvironment('chat-resumed', undefined)).toEqual({})
  })
})
