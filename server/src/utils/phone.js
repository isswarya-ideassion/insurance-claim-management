import { z } from 'zod'
import { INDIAN_MOBILE_MESSAGE, contactPhoneError, indianMobileDigits, normalizeContactPhone, normalizeIndianMobile } from '../../../shared/constants.js'

/** Indian mobile number (with or without +91), stored as "+91 98765 43210". */
export const indianMobile = z
  .string()
  .trim()
  .refine((v) => indianMobileDigits(v) !== null, INDIAN_MOBILE_MESSAGE)
  .transform(normalizeIndianMobile)

/** Phone number with a country code (Indian rules for +91), stored as "+<dial> <local>". */
export const contactPhone = z
  .string()
  .trim()
  .superRefine((v, ctx) => {
    const message = contactPhoneError(v)
    if (message) ctx.addIssue({ code: 'custom', message })
  })
  .transform(normalizeContactPhone)
