/*
 * Country / city / dial-code data from `country-state-city` (bundled data, no
 * network). Both parts are loaded on demand so they stay out of the main
 * bundle: countries (~95 kB) when a picker first opens, the large city list
 * only once a country is chosen.
 */

let countriesPromise
let citiesModulePromise
const cityCache = new Map()

export function loadCountries() {
  countriesPromise ??= import('country-state-city/lib/country.js').then((m) =>
    [...m.default.getAllCountries()].sort((a, b) => a.name.localeCompare(b.name)),
  )
  return countriesPromise
}

/** Cities of a country: [{ name, stateCode }], sorted by name. */
async function loadCityRows(isoCode) {
  if (cityCache.has(isoCode)) return cityCache.get(isoCode)
  citiesModulePromise ??= import('country-state-city/lib/city.js')
  const { default: City } = await citiesModulePromise
  const rows = City.getCitiesOfCountry(isoCode).map((c) => ({ name: c.name, stateCode: c.stateCode }))
  cityCache.set(isoCode, rows)
  return rows
}

/** City names of a country (ISO code), de-duplicated and sorted; only those of one state when `stateCode` is given. */
export async function loadCities(isoCode, stateCode = null) {
  if (!isoCode) return []
  const rows = await loadCityRows(isoCode)
  const names = rows.filter((r) => !stateCode || r.stateCode === stateCode).map((r) => r.name)
  return [...new Set(names)].sort((a, b) => a.localeCompare(b))
}

const statesCache = new Map()
/** States / provinces / regions of a country: [{ name, isoCode }], sorted by name. Empty when the country has none. */
export async function loadStates(isoCode) {
  if (!isoCode) return []
  if (statesCache.has(isoCode)) return statesCache.get(isoCode)
  const m = await import('country-state-city/lib/state.js')
  const list = (m.getStatesOfCountry ?? m.default?.getStatesOfCountry)(isoCode)
  const states = list.map((s) => ({ name: s.name, isoCode: s.isoCode })).sort((a, b) => a.name.localeCompare(b.name))
  statesCache.set(isoCode, states)
  return states
}

/** The state code a city sits in, for older claims that saved only the city. Null when ambiguous or unknown. */
export async function inferStateCode(isoCode, cityName) {
  const rows = (await loadCityRows(isoCode)).filter((r) => norm(r.name) === norm(cityName))
  const codes = [...new Set(rows.map((r) => r.stateCode))]
  return codes.length === 1 ? codes[0] : null
}

const STATE_LABELS = {
  IN: 'State / UT', US: 'State', GB: 'County / Region', IE: 'County', CA: 'Province / Territory', AU: 'State / Territory', NZ: 'Region',
  AE: 'Emirate', DE: 'State', FR: 'Region', IT: 'Region', ES: 'Region', JP: 'Prefecture', CN: 'Province', PK: 'Province', NP: 'Province',
  LK: 'Province', BD: 'Division', NG: 'State', MX: 'State', BR: 'State', ZA: 'Province', ID: 'Province', MY: 'State', KR: 'Province',
}
/** What the first-level division is called in a country (State, County / Region, Province…). */
export const stateLabelFor = (isoCode) => STATE_LABELS[isoCode] ?? 'State / Province / Region'

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
const ALIASES = { uk: 'GB', 'great britain': 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', usa: 'US', 'u.s.': 'US', 'u.s.a.': 'US', america: 'US', uae: 'AE', 'south korea': 'KR', russia: 'RU' }

/** Finds a country from saved free text: ISO code, full name or a common alias. Null when unknown. */
export function findCountry(countries, text) {
  const t = norm(text)
  if (!t) return null
  const alias = ALIASES[t]
  return countries.find((c) => (alias ? c.isoCode === alias : false) || norm(c.name) === t || c.isoCode.toLowerCase() === t) ?? null
}

/** "91" from "91", "+91" or "+358-18". */
export const dialCodeOf = (country) => String(country?.phonecode ?? '').replace(/^\+/, '').split('-')[0].replace(/\D/g, '')

export const countryLabel = (c) => `${c.name} (${c.isoCode})`

/** First country using a dial code, India winning +91 and the US winning +1. */
export function countryForDial(countries, dial) {
  const preferred = { 1: 'US', 7: 'RU', 44: 'GB', 91: 'IN' }[dial]
  return countries.find((c) => c.isoCode === preferred && dialCodeOf(c) === dial) ?? countries.find((c) => dialCodeOf(c) === dial) ?? null
}

/** Case-insensitive "contains" filter over an option's label and keywords. */
export function filterOptions(options, query) {
  const q = norm(query)
  if (!q) return options
  return options.filter((o) => norm(`${o.label} ${o.keywords ?? ''}`).includes(q))
}
