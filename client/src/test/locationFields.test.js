import { describe, expect, it, vi } from 'vitest'
import { useRef, useState } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { contactPhoneError, normalizeContactPhone, parseContactPhone } from '@shared/constants.js'

// The 8 MB city list is not needed to test the cascade: use small fixed lists.
vi.mock('@/utils/geo.js', async (orig) => {
  const real = await orig()
  const cities = { IN: ['Chennai', 'Mumbai'], GB: ['London', 'Portsmouth'] }
  return { ...real, loadCities: async (iso) => cities[iso] ?? [] }
})

const { CitySelect, CountrySelect, PhoneField, applyCountryChange } = await import('@/components/common/LocationFields.js')
const geo = await import('@/utils/geo.js')

if (!globalThis.ResizeObserver) globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

function Harness({ initial = {}, onValues }) {
  const [v, setV] = useState({ lossCountry: 'India', lossCity: '', contactPhone: '', ...initial })
  const dialTouched = useRef(false)
  onValues?.(v)
  const form = { getValues: (k) => v[k], setValue: (k, val) => setV((x) => ({ ...x, [k]: val })) }
  return (
    <div>
      <CountrySelect value={v.lossCountry} onChange={async (name, country) => {
        setV((x) => ({ ...x, lossCountry: name }))
        await applyCountryChange({ countries: await geo.loadCountries(), name, country, form, dialTouched })
      }} />
      <CitySelect country={v.lossCountry} value={v.lossCity} onChange={(c) => setV((x) => ({ ...x, lossCity: c }))} />
      <PhoneField value={v.contactPhone} onChange={(p) => setV((x) => ({ ...x, contactPhone: p }))} onDialChange={() => (dialTouched.current = true)} />
    </div>
  )
}

describe('geo helpers', () => {
  it('finds countries from saved free text and labels them with the ISO code', async () => {
    const countries = await geo.loadCountries()
    expect(geo.findCountry(countries, 'United Kingdom').isoCode).toBe('GB')
    expect(geo.findCountry(countries, ' uk ').isoCode).toBe('GB')
    expect(geo.findCountry(countries, 'IN').name).toBe('India')
    expect(geo.findCountry(countries, 'Atlantis')).toBeNull()
    expect(geo.countryLabel(geo.findCountry(countries, 'india'))).toBe('India (IN)')
    expect(geo.dialCodeOf({ phonecode: '+358-18' })).toBe('358')
    expect(geo.dialCodeOf(geo.findCountry(countries, 'US'))).toBe('1')
  })

  it('filters options by label or keyword, ignoring case', () => {
    const opts = [{ value: 'a', label: 'India (IN)', keywords: 'IN 91' }, { value: 'b', label: 'United Kingdom (GB)', keywords: 'GB 44' }]
    expect(geo.filterOptions(opts, 'unit').map((o) => o.value)).toEqual(['b'])
    expect(geo.filterOptions(opts, '91').map((o) => o.value)).toEqual(['a'])
    expect(geo.filterOptions(opts, '')).toHaveLength(2)
  })
})

describe('contact phone numbers', () => {
  it('reads older plain Indian numbers and the new format', () => {
    expect(parseContactPhone('9876543210')).toEqual({ dialCode: '91', localNumber: '9876543210' })
    expect(parseContactPhone('+91 98765 43210')).toEqual({ dialCode: '91', localNumber: '9876543210' })
    expect(parseContactPhone('+44 7911123456')).toEqual({ dialCode: '44', localNumber: '7911123456' })
    expect(normalizeContactPhone('9876543210')).toBe('+91 98765 43210')
    expect(normalizeContactPhone('+44 7911 123456')).toBe('+44 7911123456')
  })

  it('validates by country', () => {
    expect(contactPhoneError('+91 12345 67890')).toMatch(/Indian mobile/)
    expect(contactPhoneError('+44 12')).toMatch(/valid phone/)
    expect(contactPhoneError('+44 7911123456')).toBeNull()
    expect(normalizeContactPhone('+44')).toBeNull()
  })
})

describe('Country, City and phone fields', () => {
  it('searches countries by name and shows "Name (ISO)"', async () => {
    const user = userEvent.setup()
    render(<CountrySelect value="" onChange={() => {}} />)
    await user.click(screen.getByRole('combobox', { name: 'Country' }))
    await user.type(await screen.findByLabelText('Search country or code'), 'united k')
    expect(await screen.findByText(/United Kingdom \(GB\)/)).toBeInTheDocument()
    expect(screen.queryByText(/India \(IN\)/)).not.toBeInTheDocument()
  })

  it('resets the city when the country changes and syncs the dial code, which the user can override', async () => {
    const user = userEvent.setup()
    let latest
    render(<Harness initial={{ lossCountry: 'India', lossCity: 'Chennai', contactPhone: '+91 98765 43210' }} onValues={(v) => (latest = v)} />)
    await user.click(screen.getByRole('combobox', { name: 'Country' }))
    await user.type(await screen.findByLabelText('Search country or code'), 'united k')
    await user.click(await screen.findByRole('option', { name: /United Kingdom/ }))
    await waitFor(() => expect(latest.lossCountry).toBe('United Kingdom'))
    await waitFor(() => expect(latest.lossCity).toBe(''))
    expect(latest.contactPhone).toBe('+44 9876543210')

    // A city of the new country can be picked, or a custom town typed.
    await user.click(screen.getByRole('combobox', { name: 'City' }))
    await user.type(await screen.findByLabelText('Search or type a city'), 'Port')
    await user.click(await screen.findByRole('option', { name: 'Portsmouth' }))
    expect(latest.lossCity).toBe('Portsmouth')
    await user.click(screen.getByRole('combobox', { name: 'City' }))
    await user.type(await screen.findByLabelText('Search or type a city'), 'Tinyville')
    await user.click(await screen.findByRole('option', { name: /Use .Tinyville./ }))
    expect(latest.lossCity).toBe('Tinyville')

    // The user picks a dial code themselves: a later country change leaves it alone.
    await user.click(screen.getByRole('combobox', { name: 'Country dial code' }))
    await user.type(await screen.findByLabelText('Search country or code'), 'germany')
    await user.click(await screen.findByRole('option', { name: /\+49 DE/ }))
    expect(latest.contactPhone).toBe('+49 9876543210')
    await user.click(screen.getByRole('combobox', { name: 'Country' }))
    await user.type(await screen.findByLabelText('Search country or code'), 'india')
    await user.click(await screen.findByRole('option', { name: /India \(IN\)/ }))
    await waitFor(() => expect(latest.lossCountry).toBe('India'))
    expect(latest.contactPhone).toBe('+49 9876543210')
  }, 30000)

  it('keeps a city of the same country when the country is re-picked', async () => {
    const countries = await geo.loadCountries()
    const store = { lossCity: 'Mumbai', contactPhone: '' }
    const form = { getValues: (k) => store[k], setValue: (k, v) => (store[k] = v) }
    await applyCountryChange({ countries, name: 'India', country: geo.findCountry(countries, 'India'), form, dialTouched: { current: false } })
    expect(store.lossCity).toBe('Mumbai')
    expect(store.contactPhone).toBe('+91')
  })

  it('opens and edits an older claim with free-text country, city and plain phone', async () => {
    const user = userEvent.setup()
    let latest
    render(<Harness initial={{ lossCountry: 'UK', lossCity: 'Gosport', contactPhone: '9876543210' }} onValues={(v) => (latest = v)} />)
    // Shown as saved, not blanked: unknown city text stays, plain phone reads as +91.
    expect(await screen.findByRole('combobox', { name: 'Country' })).toHaveTextContent(/United Kingdom|UK/)
    expect(screen.getByRole('combobox', { name: 'City' })).toHaveTextContent('Gosport')
    expect(screen.getByRole('combobox', { name: 'Country dial code' })).toHaveTextContent('+91')
    expect(screen.getByDisplayValue('98765 43210')).toBeInTheDocument()
    // Editing the number rewrites it in the new format.
    const input = screen.getByDisplayValue('98765 43210')
    await user.clear(input)
    await user.type(input, '9123456789')
    expect(latest.contactPhone).toBe('+91 91234 56789')
  })
})
