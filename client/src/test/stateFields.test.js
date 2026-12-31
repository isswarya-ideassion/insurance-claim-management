import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { inferStateCode, loadCities, loadStates, stateLabelFor } from '@/utils/geo.js'

if (!globalThis.ResizeObserver) globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
const { StateSelect } = await import('@/components/common/LocationFields.js')

describe('state / province / region by country', () => {
  it('labels the first-level division the way each country names it', () => {
    expect(stateLabelFor('IN')).toBe('State / UT')
    expect(stateLabelFor('US')).toBe('State')
    expect(stateLabelFor('GB')).toBe('County / Region')
    expect(stateLabelFor('CA')).toBe('Province / Territory')
    expect(stateLabelFor('AE')).toBe('Emirate')
    expect(stateLabelFor('ZZ')).toBe('State / Province / Region')
  })

  it('lists the states of a country and narrows cities to the chosen state', async () => {
    const india = await loadStates('IN')
    expect(india.map((s) => s.name)).toContain('Tamil Nadu')
    const tn = india.find((s) => s.name === 'Tamil Nadu').isoCode
    const inTn = await loadCities('IN', tn)
    expect(inTn).toContain('Chennai')
    expect(inTn).not.toContain('Mumbai')
    expect(await loadCities('IN')).toContain('Mumbai') // no state chosen: whole country
    expect((await loadStates('GB')).length).toBeGreaterThan(0)
  })

  it('infers the state for an older claim that saved only a city', async () => {
    expect(await inferStateCode('IN', 'Chennai')).toBe('TN')
    expect(await inferStateCode('IN', 'Nowhereville')).toBeNull()
  })

  it('shows the country-specific label and searches states', async () => {
    const user = userEvent.setup()
    const states = [{ name: 'Tamil Nadu', isoCode: 'TN' }, { name: 'Kerala', isoCode: 'KL' }]
    let picked
    render(<StateSelect label="State / UT" states={states} value="" onChange={(n) => (picked = n)} />)
    await user.click(screen.getByRole('combobox', { name: 'State / UT' }))
    await user.type(await screen.findByLabelText('Search state / ut'), 'tam')
    expect(screen.queryByRole('option', { name: 'Kerala' })).not.toBeInTheDocument()
    await user.click(await screen.findByRole('option', { name: 'Tamil Nadu' }))
    expect(picked).toBe('Tamil Nadu')
  })
})
