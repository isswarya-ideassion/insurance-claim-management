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

/** City names of a country (ISO code), de-duplicated and sorted. */
export async function loadCities(isoCode) {
  if (!isoCode) return []
  if (cityCache.has(isoCode)) return cityCache.get(isoCode)
  citiesModulePromise ??= import('country-state-city/lib/city.js')
  const { default: City } = await citiesModulePromise
  const names = [...new Set(City.getCitiesOfCountry(isoCode).map((c) => c.name))].sort((a, b) => a.localeCompare(b))
  cityCache.set(isoCode, names)
  return names
}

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
