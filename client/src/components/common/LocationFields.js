import { useEffect, useMemo, useState } from 'react'
import { parseContactPhone, formatContactPhone } from '@shared/constants.js'
import { Combobox } from '@/components/common/Combobox.js'
import { Input } from '@/components/ui/input.js'
import { cn } from '@/lib/utils.js'
import { countryLabel, dialCodeOf, findCountry, loadCities, loadCountries, loadStates, stateLabelFor } from '@/utils/geo.js'

/** Loaded country list ([] until the data arrives). */
export function useCountries() {
  const [countries, setCountries] = useState([])
  useEffect(() => {
    let live = true
    loadCountries().then((c) => live && setCountries(c))
    return () => {
      live = false
    }
  }, [])
  return countries
}

/** Country by full name. `value` is the stored name; an unrecognised older entry is still shown. */
export function CountrySelect({ value, onChange, ...props }) {
  const countries = useCountries()
  const options = useMemo(() => countries.map((c) => ({ value: c.name, label: `${c.flag} ${countryLabel(c)}`, keywords: `${c.isoCode} ${c.phonecode}` })), [countries])
  // Older free text ("UK", "united kingdom") resolves to the canonical name for display.
  const known = findCountry(countries, value)
  return (
    <Combobox
      {...props}
      value={known?.name ?? value}
      onChange={(name) => onChange(name, countries.find((c) => c.name === name))}
      options={options}
      loading={countries.length === 0}
      placeholder="Select country"
      searchPlaceholder="Search country or code"
      aria-label={props['aria-label'] ?? 'Country'}
    />
  )
}

/**
 * City of `country` (a country name). Offers the country's cities, plus a
 * "Use …" entry for a town that is not listed. Disabled until a country is set.
 */
export function CitySelect({ country, stateCode = null, value, onChange, countries: given, ...props }) {
  const own = useCountries()
  const countries = given ?? own
  const iso = findCountry(countries, country)?.isoCode
  const [cities, setCities] = useState([])
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    let live = true
    setCities([])
    if (!iso) return undefined
    setLoading(true)
    loadCities(iso, stateCode)
      .then((c) => live && setCities(c))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [iso, stateCode])
  const options = useMemo(() => cities.map((c) => ({ value: c, label: c })), [cities])
  return (
    <Combobox
      {...props}
      value={value}
      onChange={onChange}
      options={options}
      loading={loading}
      allowCustom
      disabled={props.disabled || !country}
      placeholder={country ? 'Select or type a city' : 'Select a country first'}
      searchPlaceholder="Search or type a city"
      aria-label={props['aria-label'] ?? 'City'}
    />
  )
}

/** States of the selected country (empty when it has none), with the country's own label for them. */
export function useStates(country, countries) {
  const iso = findCountry(countries, country)?.isoCode ?? null
  const [states, setStates] = useState([])
  useEffect(() => {
    let live = true
    setStates([])
    if (iso) loadStates(iso).then((s) => live && setStates(s))
    return () => {
      live = false
    }
  }, [iso])
  return { iso, states, label: stateLabelFor(iso) }
}

/** State / province / region of `country`, labelled the way that country names it. Hidden by the caller when the country has none. */
export function StateSelect({ states, value, onChange, label, ...props }) {
  const options = useMemo(() => states.map((s) => ({ value: s.name, label: s.name })), [states])
  return (
    <Combobox
      {...props}
      value={value}
      onChange={(name) => onChange(name, states.find((s) => s.name === name))}
      options={options}
      loading={states.length === 0}
      placeholder={`Select ${label.toLowerCase()}`}
      searchPlaceholder={`Search ${label.toLowerCase()}`}
      aria-label={props['aria-label'] ?? label}
    />
  )
}

/** Resolves once the city list for `countryName` is loaded: true when `city` is one of its cities. */
export async function cityBelongsToCountry(countries, countryName, city) {
  const iso = findCountry(countries, countryName)?.isoCode
  if (!iso || !city) return false
  const list = await loadCities(iso)
  return list.some((c) => c.toLowerCase() === String(city).trim().toLowerCase())
}

/**
 * Country changed by the user: clears the city unless it belongs to the new
 * country, and moves the phone dial code to the country's unless the user has
 * chosen one themselves. `form` is { getValues, setValue }; `dialTouched` a ref.
 */
export async function applyCountryChange({ countries, name, country, form, dialTouched }) {
  form.setValue('lossState', '', { shouldDirty: true }) // a state belongs to one country
  const city = form.getValues('lossCity')
  if (city && !(await cityBelongsToCountry(countries, name, city))) form.setValue('lossCity', '', { shouldDirty: true })
  if (country && !dialTouched.current) {
    const { localNumber } = parseContactPhone(form.getValues('contactPhone'))
    form.setValue('contactPhone', formatContactPhone({ dialCode: dialCodeOf(country), localNumber }), { shouldDirty: true })
  }
}

/**
 * Phone number with a searchable dial-code picker. `value` is the stored text
 * ("+91 98765 43210", an older "9876543210", or "+44"); `onChange` receives the
 * canonical "+<dial> <number>". `onDialChange` fires only when the user picks a
 * code, so a parent can stop syncing it from the country.
 */
export function PhoneField({ value, onChange, onDialChange, id, className, invalid, ...props }) {
  const countries = useCountries()
  const { dialCode, localNumber } = parseContactPhone(value)
  const options = useMemo(() => {
    const list = []
    for (const c of countries) {
      const dial = dialCodeOf(c)
      if (dial) list.push({ value: `${c.isoCode}:${dial}`, label: `+${dial} ${c.isoCode}`, keywords: `${c.name} ${dial}` })
    }
    return list
  }, [countries])
  // Selected entry: the first country with this dial code (India for +91).
  const selected = options.find((o) => o.value === `IN:${dialCode}`) ?? options.find((o) => o.value.endsWith(`:${dialCode}`))
  const emit = (dial, local) => onChange(formatContactPhone({ dialCode: dial, localNumber: local }))
  return (
    <div className={cn('flex gap-2', className)}>
      <div className="w-32 shrink-0">
        <Combobox
          value={selected?.value ?? ''}
          options={options}
          loading={countries.length === 0}
          placeholder={`+${dialCode}`}
          searchPlaceholder="Search country or code"
          aria-label="Country dial code"
          onChange={(v) => {
            const dial = v.split(':')[1]
            onDialChange?.(dial)
            emit(dial, localNumber)
          }}
        />
      </div>
      <Input
        id={id}
        type="tel"
        inputMode="numeric"
        autoComplete="tel-national"
        placeholder={dialCode === '91' ? '98765 43210' : 'Phone number'}
        aria-invalid={invalid || undefined}
        value={dialCode === '91' && localNumber.length > 5 ? `${localNumber.slice(0, 5)} ${localNumber.slice(5, 10)}` : localNumber}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, '')
          emit(dialCode, dialCode === '91' ? digits.slice(0, 10) : digits.slice(0, 14))
        }}
        {...props}
      />
    </div>
  )
}
