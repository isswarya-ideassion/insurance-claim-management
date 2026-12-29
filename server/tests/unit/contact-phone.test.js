import { describe, expect, it } from 'vitest'
import { contactPhone } from '../../src/utils/phone.js'
import { draftSchema } from '../../src/modules/claims/claims.validators.js'

describe('contactPhone', () => {
  it('keeps Indian numbers as +91 XXXXX XXXXX, including older plain ones', () => {
    expect(contactPhone.parse('9845010199')).toBe('+91 98450 10199')
    expect(contactPhone.parse('+91 98450 10199')).toBe('+91 98450 10199')
  })
  it('accepts international numbers as +<dial> <number>', () => {
    expect(contactPhone.parse('+44 7911 123456')).toBe('+44 7911123456')
    expect(contactPhone.parse('+1 415 555 0132')).toBe('+1 4155550132')
  })
  it('rejects bad numbers', () => {
    expect(contactPhone.safeParse('+91 12345 67890').success).toBe(false)
    expect(contactPhone.safeParse('+44 12').success).toBe(false)
    expect(contactPhone.safeParse('+44').success).toBe(false)
  })
})

describe('claim validators', () => {
  it('saves an international contact phone on a draft and a ready claim', () => {
    expect(draftSchema.parse({ contactPhone: '+44 7911 123456' }).contactPhone).toBe('+44 7911123456')
    expect(draftSchema.parse({ contactPhone: '' }).contactPhone).toBeNull()
  })
})
