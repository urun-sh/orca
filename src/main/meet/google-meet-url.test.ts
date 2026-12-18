import { describe, expect, it } from 'vitest'
import { googleMeetUrl } from './google-meet-url'

describe('googleMeetUrl', () => {
  it.each([
    'https://meet.google.com/upy-ptup-jxs',
    'meet.google.com/upy-ptup-jxs',
    'meet.google.com/meet/upy-ptup-jxs',
    '<https://meet.google.com/upy-ptup-jxs>',
    '<https://meet.google.com/upy-ptup-jxs|meet.google.com/upy-ptup-jxs>',
    'https://meet.google.com/UPY-PTUP-JXS/?authuser=0',
    '  http://meet.google.com/upy-ptup-jxs  '
  ])('normalises %s', (text) => {
    expect(googleMeetUrl(text)).toBe('https://meet.google.com/upy-ptup-jxs')
  })

  it.each([
    'https://meet.google.com/',
    'https://meet.google.com/upy-ptup',
    'https://meet.google.com.evil.example/upy-ptup-jxs',
    'https://zoom.us/j/123',
    'javascript://meet.google.com/upy-ptup-jxs',
    'not a link'
  ])('refuses %s', (text) => {
    expect(googleMeetUrl(text)).toBeNull()
  })
})
