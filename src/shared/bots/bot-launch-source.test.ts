import { describe, expect, it } from 'vitest'
import type { Bot } from '../bot-types'
import { applyBotUpdates } from '../rpc-contract/bots-params'
import { botLaunchPinsModel } from './bot-launch'

const bot = { agent: 'omp', members: [], launch: { model: 'gpt-5' } } as unknown as Bot

describe('bot launch source', () => {
  it('pins a launch the owner saves', () => {
    expect(applyBotUpdates(bot, { launch: { model: 'gpt-6' } }).launchSource).toBe('pin')
  })

  it('keeps a launch taken from a chat pick as a pick', () => {
    const next = applyBotUpdates(bot, { launch: { model: 'gpt-6' }, launchSource: 'pick' })
    expect(next.launchSource).toBe('pick')
  })

  it('drops the source with the launch', () => {
    const pinned = { ...bot, launchSource: 'pin' } as Bot
    expect(applyBotUpdates(pinned, { launch: null })).not.toHaveProperty('launchSource')
  })

  it('pins a model only when the bot says pin for that same model', () => {
    const pinned = { launch: { model: 'gpt-5' }, launchSource: 'pin' } as Bot
    expect(botLaunchPinsModel(pinned, 'gpt-5')).toBe(true)
    expect(botLaunchPinsModel(pinned, 'gpt-6')).toBe(false)
    expect(botLaunchPinsModel({ ...pinned, launchSource: 'pick' } as Bot, 'gpt-5')).toBe(false)
    expect(botLaunchPinsModel({ launch: { model: 'gpt-5' } } as Bot, 'gpt-5')).toBe(false)
    expect(botLaunchPinsModel(pinned, undefined)).toBe(false)
  })
})
