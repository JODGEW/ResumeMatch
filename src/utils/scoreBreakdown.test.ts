import { describe, expect, it } from 'vitest'
import { isNotRequired } from './scoreBreakdown'

const FIELDS = {
  technical: 'technicalSkills',
  tools: 'tools',
  softSkills: 'softSkills',
  experience: 'experienceLevel',
} as const

const CATEGORIES = Object.keys(FIELDS) as (keyof typeof FIELDS)[]

const FILLED = {
  technicalSkills: ['TypeScript'],
  tools: ['Git'],
  softSkills: ['Communication'],
  experienceLevel: ['2+ years of synthetic testing'],
}

describe('isNotRequired', () => {
  it.each(CATEGORIES)('%s follows its own field and no other', category => {
    const extracted = { ...FILLED, [FIELDS[category]]: [] }
    expect(CATEGORIES.filter(other => isNotRequired(other, extracted, null))).toEqual([category])
  })

  it.each(CATEGORIES)('%s keeps its score when the field has entries', category => {
    expect(isNotRequired(category, FILLED, null)).toBe(false)
  })

  it.each(CATEGORIES)('%s keeps its score when the field is missing', category => {
    expect(isNotRequired(category, {}, null)).toBe(false)
  })

  it.each([null, undefined, '', 'none', 0, false, {}, { length: 0 }])(
    'keeps every score when a field is %j',
    value => {
      const extracted = Object.fromEntries(Object.values(FIELDS).map(field => [field, value]))
      expect(CATEGORIES.filter(category => isNotRequired(category, extracted, null))).toEqual([])
    },
  )

  it.each([null, undefined, '', 'tools', 3, []])('keeps every score when extractedKeywords is %j', extracted => {
    expect(CATEGORIES.filter(category => isNotRequired(category, extracted, null))).toEqual([])
  })

  it.each(['4', '0', 4, 0])('keeps the experience score when requiredYears is %j', requiredYears => {
    expect(isNotRequired('experience', { experienceLevel: [] }, requiredYears)).toBe(false)
  })

  it.each([null, undefined, '', '  '])('does not count requiredYears %j as a value', requiredYears => {
    expect(isNotRequired('experience', { experienceLevel: [] }, requiredYears)).toBe(true)
  })

  it('does not let requiredYears affect the other categories', () => {
    expect(isNotRequired('tools', { tools: [] }, '4')).toBe(true)
  })
})
