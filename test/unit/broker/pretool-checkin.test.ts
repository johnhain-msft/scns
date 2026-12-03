/**
 * Pre-tool check-in (#107) — hysteresis (no flapping on a noisy
 * boundary), the per-session cap, one ask per episode, and fail-open.
 */

import { describe, it, expect } from 'vitest'
import {
  ASK_ALARM_OFF,
  ASK_ALARM_ON,
  ASK_SESSION_CAP,
  createPretoolCheckinService,
} from '../../../src/broker/services/pretool-checkin.js'

describe('pretool check-in', () => {
  it('arms once at the ON threshold and never twice for the same episode', () => {
    let alarm = ASK_ALARM_ON + 0.1
    const service = createPretoolCheckinService({ getAlarmShare: () => alarm })
    expect(service.shouldCheckIn('s1')).toBe(true)
    // still hot — the episode's ask is spent, however often we consult
    expect(service.shouldCheckIn('s1')).toBe(false)
    alarm = ASK_ALARM_ON + 0.3
    expect(service.shouldCheckIn('s1')).toBe(false)
  })

  it('hysteresis: a noisy boundary cannot flap asks', () => {
    // oscillate between ON-0.01 and ON+0.01 WITHOUT dropping below OFF
    const readings = [0.51, 0.49, 0.52, 0.48, 0.51, 0.5]
    let i = 0
    const service = createPretoolCheckinService({ getAlarmShare: () => readings[i]! })
    const results = readings.map(() => {
      const r = service.shouldCheckIn('s1')
      i = Math.min(i + 1, readings.length - 1)
      return r
    })
    expect(results.filter(Boolean)).toHaveLength(1) // first crossing only
  })

  it('re-arms only after alarm cools below the OFF threshold', () => {
    let alarm = 0.6
    const service = createPretoolCheckinService({ getAlarmShare: () => alarm })
    expect(service.shouldCheckIn('s1')).toBe(true)
    alarm = 0.4 // below ON but NOT below OFF — still the same episode
    expect(service.shouldCheckIn('s1')).toBe(false)
    alarm = ASK_ALARM_OFF - 0.05 // episode over
    expect(service.shouldCheckIn('s1')).toBe(false) // cooled — and below ON anyway
    alarm = 0.7 // a NEW crossing
    expect(service.shouldCheckIn('s1')).toBe(true)
  })

  it('caps per session and keeps sessions isolated', () => {
    let alarm = 0.9
    const service = createPretoolCheckinService({ getAlarmShare: () => alarm })
    for (let episode = 0; episode < ASK_SESSION_CAP; episode++) {
      expect(service.shouldCheckIn('s1')).toBe(true)
      alarm = 0.1 // cool off
      expect(service.shouldCheckIn('s1')).toBe(false)
      alarm = 0.9 // re-arm
    }
    expect(service.shouldCheckIn('s1')).toBe(false) // capped forever
    expect(service.shouldCheckIn('s2')).toBe(true) // fresh session unaffected
  })

  it('fails open on missing state, junk, and throwing deps', () => {
    const noState = createPretoolCheckinService({ getAlarmShare: () => null })
    expect(noState.shouldCheckIn('s1')).toBe(false)
    const nan = createPretoolCheckinService({ getAlarmShare: () => NaN })
    expect(nan.shouldCheckIn('s1')).toBe(false)
    const throwing = createPretoolCheckinService({
      getAlarmShare: () => {
        throw new Error('store down')
      },
    })
    expect(throwing.shouldCheckIn('s1')).toBe(false)
    const ok = createPretoolCheckinService({ getAlarmShare: () => 0.9 })
    expect(ok.shouldCheckIn('')).toBe(false)
  })
})
