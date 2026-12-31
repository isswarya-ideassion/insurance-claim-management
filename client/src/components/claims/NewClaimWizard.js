import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Controller, useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, ArrowLeft, ArrowRight, Check, CheckCircle2, Save, Send, ShieldCheck, Trash2, Upload, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { LOSS_TYPES, POLICY_TYPE_LABELS, REQUIRED_DOCUMENTS, humanize, normalizeContactPhone } from '@shared/constants.js'
import { claimsService, policiesService } from '@/services/claimsService.js'
import { documentsService } from '@/services/documentsService.js'
import { withRequestSignal } from '@/services/apiClient.js'
import { useAuth } from '@/context/AuthContext.js'
import { createClaimFormSchema, STEP_FIELDS, serverFieldToForm, stepForField, toDraftPayload } from '@/schemas/claimSchemas.js'
import { FormField, KeyValue } from '@/components/common/FormField.js'
import { CitySelect, CountrySelect, PhoneField, StateSelect, applyCountryChange, useCountries, useStates } from '@/components/common/LocationFields.js'
import { dialCodeOf } from '@/utils/geo.js'
import { ConfirmDialog } from '@/components/common/ConfirmDialog.js'
import { Button } from '@/components/ui/button.js'
import { Input, Textarea } from '@/components/ui/input.js'
import { Select } from '@/components/ui/select.js'
import { FormDateTimePicker } from '@/components/ui/date-time-picker.js'
import { Checkbox } from '@/components/ui/misc.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.js'
import { RequiredDocumentsChecklist } from '@/components/documents/DocumentList.js'
import { UploadDocumentDialog } from '@/components/documents/DocumentDialogs.js'
import { DraftDocumentsList, useDraftDocumentUploads } from '@/components/claims/DraftDocuments.js'
import { StatusBadge } from '@/components/common/StatusBadge.js'
import { formatDate, formatDateTime, formatMoney, toDateTimeLocal } from '@/utils/format.js'
import { cn } from '@/lib/utils.js'
import { inferStateCode, loadCities } from '@/utils/geo.js'

const STEPS = [
  { n: 1, label: 'Policy' },
  { n: 2, label: 'Incident' },
  { n: 3, label: 'Loss details' },
  { n: 4, label: 'Documents' },
  { n: 5, label: 'Contact' },
  { n: 6, label: 'Review & submit' },
]

function getMedicalClaimContext(policy, lossType) {
  const isHealthClaim = policy?.policy_type === 'HEALTH'
  const isTravelMedicalClaim =
    policy?.policy_type === 'TRAVEL' && lossType === 'MEDICAL_ABROAD'

  return {
    isMedicalClaim: isHealthClaim || isTravelMedicalClaim,
    isHealthClaim,
    isTravelMedicalClaim,
  }
}

const submissionKeyFor = (draftId) => {
  const storageKey = `harborpoint.submission.${draftId}`
  let key = sessionStorage.getItem(storageKey)
  if (!key) {
    key = crypto.randomUUID()
    sessionStorage.setItem(storageKey, key)
  }
  return key
}

function Stepper({ step, maxReached, onJump, steps = STEPS  }) {
  return (
    <ol className="flex items-center gap-1 overflow-x-auto pb-1" aria-label="Claim steps">
      {steps.map((s, i) => {
        const done = s.n < step
        const current = s.n === step
        return (
          <li key={s.n} className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={s.n > maxReached}
              onClick={() => onJump(s.n)}
              aria-current={current ? 'step' : undefined}
              className={cn(
                'flex items-center gap-2 rounded-full px-2.5 py-1.5 text-sm transition-colors disabled:cursor-not-allowed',
                current ? 'bg-primary text-primary-foreground' : done ? 'text-foreground hover:bg-muted' : 'text-muted-foreground',
              )}
            >
              <span className={cn('flex size-6 items-center justify-center rounded-full text-xs font-semibold', current ? 'bg-white/15' : done ? 'bg-accent text-white' : 'bg-muted')}>
                {done ? <Check className="size-3.5" /> : s.n}
              </span>
              <span className="hidden sm:inline">{s.label}</span>
            </button>
            {i < steps.length - 1 && <span className="h-px w-4 bg-border sm:w-6" aria-hidden="true" />}
          </li>
        )
      })}
    </ol>
  )
}

export function NewClaimWizard({ draftId: initialDraftId, initialPolicy }) {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [draftId, setDraftId] = useState(initialDraftId || null)
  const [step, setStep] = useState(1)
  const [maxReached, setMaxReached] = useState(1)
  const [policies, setPolicies] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [eligibility, setEligibility] = useState(null)
  const [documents, setDocuments] = useState([])
  const [uploadOpen, setUploadOpen] = useState(false)
  const [duplicate, setDuplicate] = useState(null)
  const [discardOpen, setDiscardOpen] = useState(false)
  const draftUploads = useDraftDocumentUploads({ claimId: draftId, documents, setDocuments })

  const form = useForm({
  resolver: (values, context, options) => {
    const selectedPolicy = policies.find(
      (p) => p.external_policy_no === values.policyNumber
    )

    const claimContext = getMedicalClaimContext(
      selectedPolicy,
      values.lossType
    )

    return zodResolver(
      createClaimFormSchema(claimContext)
    )(values, context, options)
  },
    mode: 'onTouched',
    defaultValues: {
      policyNumber: initialPolicy || '',
      insuredName: '',
      lossDate: '',
      lossLocation: '',
      lossCity: '',
      lossState: '', // only narrows the city list; the claim stores city and country
      lossCountry: 'India',
      lossType: '',
      lossDescription: '',
      estimatedLoss: '',
      affectedAsset: '',
      contactName: user?.fullName || '',
      contactPhone: normalizeContactPhone(user?.phone) || '',
      contactEmail: user?.email || '',
      declarationAccepted: false,
    },
  })
  const countries = useCountries()
  // Once the user picks a dial code themselves, choosing a country no longer changes it.
  const dialTouched = useRef(false)
  const { register, control, watch, setValue, getValues, trigger, setError, clearErrors, formState } = form
  const policyNumber = watch('policyNumber')
  const lossCountry = watch('lossCountry')
  const lossState = watch('lossState')
  const lossCity = watch('lossCity')
  const { iso: countryIso, states, label: stateLabel } = useStates(lossCountry, countries)
  const selectedState = states.find((s) => s.name === lossState) ?? null
  // Older claims saved only the city: show the state it is in, when that is unambiguous.
  useEffect(() => {
    const city = getValues('lossCity')
    if (!countryIso || !city || getValues('lossState') || states.length === 0) return
    inferStateCode(countryIso, city).then((code) => {
      const found = states.find((s) => s.isoCode === code)
      if (found && !getValues('lossState')) setValue('lossState', found.name)
    })
  }, [countryIso, states, lossCity]) // eslint-disable-line react-hooks/exhaustive-deps
  const lossDate = watch('lossDate')
  const lossType = watch('lossType')
  const estimatedLoss = watch('estimatedLoss')
  const policy = useMemo(() => policies.find((p) => p.external_policy_no === policyNumber), [policies, policyNumber])

  const { isMedicalClaim, isHealthClaim, isTravelMedicalClaim } =
  getMedicalClaimContext(policy, lossType)

const claimSteps = isMedicalClaim
  ? [
      { n: 1, label: 'Policy' },
      { n: 2, label: 'Incident Details' },
      { n: 3, label: 'Medical Expenses' },
      { n: 4, label: 'Medical Documents' },
      { n: 5, label: 'Contact' },
      { n: 6, label: 'Review & Submit' },
    ]
  : STEPS

const medicalLabels = {
  eventHeading: isHealthClaim
    ? 'Tell us about the incident'
    : 'Tell us about the medical emergency abroad',

  date: 'Date and time of incident',

  type: isHealthClaim
    ? 'Type of Medical Treatment'
    : 'Travel Claim Reason',

  location: isHealthClaim
    ? 'Hospital / Clinic Location'
    : 'Hospital / Clinic Abroad',

  description: isHealthClaim
    ? 'Medical Details'
    : 'Medical Emergency and Treatment Details',

  detailsHeading: isHealthClaim
    ? 'Medical Expense Details'
    : 'Overseas Medical Expense Details',

  amount: isHealthClaim
    ? 'Estimated Medical Expenses (₹)'
    : 'Estimated Overseas Medical Expenses (₹)',

  asset: isMedicalClaim
  ? 'Patient Name'
  : 'Traveller Name',

  documentsHeading: isHealthClaim
    ? 'Medical Documents'
    : 'Overseas Medical Supporting Documents',

  estimatedAmount: isHealthClaim
    ? 'Estimated Medical Expenses'
    : 'Estimated Overseas Medical Expenses',

  incidentSummary: isHealthClaim
    ? 'Incident Details'
    : 'Medical Emergency Abroad',
}
  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    async function load() {
      try {
        const res = await withRequestSignal(controller.signal, () => policiesService.list({ pageSize: 100 }))
        if (cancelled) return
        setPolicies(res.data)
        if (initialDraftId) {
          const detail = await withRequestSignal(controller.signal, () => claimsService.get(initialDraftId))
          if (cancelled) return
          const c = detail.claim
          if (c.status !== 'DRAFT') {
            navigate(`/customer/claims/${c.id}`, { replace: true })
            return
          }
          form.reset({
            policyNumber: detail.policy?.external_policy_no || '',
            insuredName: c.insured_name || '',
            lossDate: toDateTimeLocal(c.loss_date),
            lossLocation: c.loss_location || '',
            lossCity: c.loss_city || '',
            lossCountry: c.loss_country || 'India',
            lossType: c.loss_type || '',
            lossDescription: c.loss_description || '',
            estimatedLoss: c.estimated_loss ?? '',
            affectedAsset: c.affected_asset || '',
            contactName: c.contact_name || user?.fullName || '',
            contactPhone: normalizeContactPhone(c.contact_phone || user?.phone) || '',
            contactEmail: c.contact_email || user?.email || '',
            declarationAccepted: Boolean(c.declaration_accepted),
          })
          setStep(c.draft_step || 1)
          setMaxReached(c.draft_step || 1)
          const docs = await withRequestSignal(controller.signal, () => documentsService.list(initialDraftId))
          if (!cancelled) setDocuments(docs)
        }
      } catch (err) {
        if (!cancelled && err?.name !== 'AbortError') toast.error(err.message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [initialDraftId])

  useEffect(() => {
  if (policy && !getValues('insuredName')) {
    setValue('insuredName', policy.insured_name)
  }

  if (
    policy &&
    policy.policy_type !== 'HEALTH' &&
    !getValues('affectedAsset')
  ) {
    setValue('affectedAsset', policy.insured_asset || '')
  }
}, [policy])

  useEffect(() => {
    if (!policyNumber) return setEligibility(null)
    let cancelled = false
    const controller = new AbortController()
    const handle = setTimeout(() => {
      withRequestSignal(controller.signal, () =>
        policiesService.eligibility({
          policyNumber,
          lossDate: lossDate ? new Date(lossDate).toISOString() : undefined,
          lossType: lossType || undefined,
          estimatedLoss: estimatedLoss === '' ? undefined : Number(estimatedLoss),
        }),
      )
        .then((result) => !cancelled && setEligibility(result))
        .catch((err) => !cancelled && err?.name !== 'AbortError' && setEligibility(null))
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(handle)
      controller.abort()
    }
  }, [policyNumber, lossDate, lossType, estimatedLoss])

  async function saveDraft(nextStep = step, { silent = false } = {}) {
    setSaving(true)
    try {
      const payload = toDraftPayload(getValues(), nextStep)
      if (draftId) {
        await claimsService.updateDraft(draftId, payload)
      } else {
        const created = await claimsService.createDraft(payload)
        setDraftId(created.id)
        window.history.replaceState(null, '', `/customer/claims/${created.id}/edit`)
      }
      if (!silent) toast.success('Draft saved')
      return true
    } catch (err) {
  if (Array.isArray(err.details)) {
    err.details.forEach((d) => {
      const field = serverFieldToForm(d.field)

      if (STEP_FIELDS && Object.values(STEP_FIELDS).flat().includes(field)) {
        setError(field, {
          type: 'server',
          message: d.message,
        })
      }
    })
  }

  toast.error(err.message || 'Unable to save your claim. Please try again.')
  return false
} finally {
      setSaving(false)
    }
  }


  async function goNext() {
    const valid = await trigger(STEP_FIELDS[step])
    if (!valid) return
    if (step === 1 && policy && policy.status !== 'ACTIVE') {
      setError('policyNumber', { message: `This policy is ${policy.status.toLowerCase()} and cannot be used for a new claim` })
      return
    }
    const next = step + 1
    if (await saveDraft(next, { silent: true })) {
      setStep(next)
      setMaxReached((m) => Math.max(m, next))
      document.getElementById('main')?.scrollTo({ top: 0, behavior: 'smooth' })
    }
  }

  async function submit(confirmSeparateClaim = false) {
    const valid = await trigger()
    if (!valid) {
      const first = Object.keys(form.formState.errors)[0]
      if (first) setStep(stepForField(first))
      toast.error('Please complete the highlighted fields')
      return
    }
    if (!(await saveDraft(6, { silent: true }))) return
    setSubmitting(true)
    try {
      const res = await claimsService.submit(draftId, { submissionKey: submissionKeyFor(draftId), confirmSeparateClaim })
      sessionStorage.removeItem(`harborpoint.submission.${draftId}`)
      toast.success(`Claim ${res.data.claim_number} submitted`, { description: res.meta?.replayed ? 'This submission had already been received.' : 'We will keep you updated here and by notification.' })
      navigate(`/customer/claims/${draftId}`, { replace: true })
   } catch (err) {
  if (err.code === 'POSSIBLE_DUPLICATE') {
    setDuplicate(err.details.existing)
  } else if (err.code === 'ALREADY_SUBMITTED') {
    navigate(`/customer/claims/${draftId}`, { replace: true })
  } else if (Array.isArray(err.details) && err.details.length > 0) {

    const validFields = Object.values(STEP_FIELDS).flat()
    const mappedErrors = err.details
      .map((d) => ({
        field: serverFieldToForm(d.field),
        message: d.message,
      }))
      .filter((d) => validFields.includes(d.field))

    mappedErrors.forEach((d) => {
      setError(d.field, {
        type: 'server',
        message: d.message,
      })
    })

    if (mappedErrors.length > 0) {
      setStep(stepForField(mappedErrors[0].field))
    }

    toast.error(err.message || 'Please correct the highlighted errors.')
  } else {
    toast.error(err.message || 'Unable to submit your claim. Please try again.')
  }
}finally {
      setSubmitting(false)
    }
  }

  if (loading) return <div className="h-96 animate-pulse rounded-xl bg-slate-200/70" aria-busy="true" aria-label="Loading claim form" />

  const errors = formState.errors
  const categories = policy ? LOSS_TYPES[policy.policy_type] || [] : []
  const values = getValues()
  const required = policy ? REQUIRED_DOCUMENTS[policy.policy_type] || [] : []
  // A rejected upload does not count; the customer must upload it again.
  const missingDocs = required.filter((cat) => !documents.some((d) => d.doc_type === cat && d.status !== 'REJECTED'))

  return (
    <div className="rounded-xl border bg-card shadow-sm">
      <div className="border-b p-4 sm:px-6">
        <Stepper step={step} maxReached={maxReached} onJump={(n) => n <= maxReached && setStep(n)} steps={claimSteps}/>
      </div>
      <form onSubmit={(e) => e.preventDefault()} noValidate className="p-4 sm:p-6">
        <AnimatePresence mode="wait">
          <motion.div key={step} initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }} className="min-h-[340px]">
            {step === 1 && (
              <div className="space-y-5">
                <h2 className="text-lg font-semibold">Which policy is this claim for?</h2>
                {policies.length === 0 && <p className="text-sm text-muted-foreground">No policies are linked to your account. Contact HarborPoint to link your policy.</p>}
                <div className="grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="Policy">
                  {policies.map((p) => {
                    const selected = policyNumber === p.external_policy_no
                    const disabled = p.status !== 'ACTIVE'
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => {
                              clearErrors()

                              setValue('policyNumber', p.external_policy_no, {
                                shouldValidate: true,
                              })

                              setValue('lossType', '')
                              setValue('insuredName', p.insured_name)

                              setValue(
                                'affectedAsset',
                                p.policy_type === 'HEALTH' ? '' : p.insured_asset || ''
                              )
                            }}
                        className={cn('rounded-xl border p-4 text-left transition-colors', selected ? 'border-accent bg-teal-50/60 ring-1 ring-accent' : 'hover:border-slate-300', disabled && 'opacity-60')}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">{p.external_policy_no}</span>
                          <StatusBadge value={p.status} />
                        </div>
                        <p className="mt-1 text-sm">{POLICY_TYPE_LABELS[p.policy_type]} · {p.insured_asset}</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {formatDate(p.effective_date)} – {formatDate(p.expiry_date)} · Sum insured {formatMoney(p.sum_insured)}
                        </p>
                      </button>
                    )
                  })}
                </div>
                {errors.policyNumber && <p className="text-sm font-medium text-destructive" role="alert">{errors.policyNumber.message}</p>}
                {policy && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <FormField label="Policy type">
                      <Input value={POLICY_TYPE_LABELS[policy.policy_type]} readOnly className="bg-muted" />
                    </FormField>
                    <FormField label="Insured name" hint="As shown on your policy. Contact us if it needs correcting." error={errors.insuredName?.message} required>
                      <Input {...register('insuredName')} readOnly tabIndex={-1} className="cursor-not-allowed bg-muted" />
                    </FormField>
                  </div>
                )}
              </div>
            )}

            {step === 2 && (
              <div className="grid gap-4 sm:grid-cols-2">
                <h2 className="text-lg font-semibold sm:col-span-2">{isMedicalClaim ? medicalLabels.eventHeading : 'What happened?'}</h2>
                {/* LEFT SIDE - LOSS TYPE */}
                <FormField
                  label={isMedicalClaim ? medicalLabels.type : 'Loss type'}
                  error={errors.lossType?.message}
                  required
                >
                  <Controller
                    control={control}
                    name="lossType"
                    render={({ field }) => (
                      <Select
                        value={field.value}
                        onValueChange={(value) => {
                          clearErrors([
                            'lossType',
                            'affectedAsset',
                            'lossDescription',
                            'lossLocation',
                            'estimatedLoss',
                          ])

                          field.onChange(value)

                          if (policy?.policy_type === 'TRAVEL') {
                            setValue(
                              'affectedAsset',
                              value === 'MEDICAL_ABROAD'
                                ? ''
                                : policy.insured_asset || '',
                              { shouldValidate: true }
                            )
                          }
                        }}
                        placeholder={isMedicalClaim ? 'Select medical event type' : 'Select loss type'}
                        options={categories.map((c) => ({
                          value: c,
                          label: c === 'MEDICAL_ABROAD'
                            ? 'Emergency medical treatment overseas'
                            : humanize(c),
                        }))}
                      />
                    )}
                  />
                </FormField>

                {/* RIGHT SIDE - DATE AND TIME */}
                <FormField
                  label={isMedicalClaim ? medicalLabels.date : 'Loss date and time'}
                  error={errors.lossDate?.message}
                  required
                >
                  <FormDateTimePicker name="lossDate" control={control} max={toDateTimeLocal(new Date())} />
                </FormField>
               {isMedicalClaim && (
              <FormField
                label="Hospital Name"
                error={errors.hospitalName?.message}
                required
              >
                <Input
                  placeholder="Enter hospital or clinic name"
                  {...register('hospitalName')}
                />
              </FormField>
            )}
                                <FormField
                  label={isMedicalClaim ? medicalLabels.location : 'Loss location'}
                  hint={
                    isMedicalClaim
                      ? isHealthClaim
                        ? 'Enter the hospital or clinic name and address'
                        : 'Enter the hospital or clinic name and address in the country where treatment was received'
                      : 'Street address, landmark or a clear description of the place'
                  }
                  error={errors.lossLocation?.message}
                  required
                  className="sm:col-span-2"
>
                  <Textarea className="min-h-24" placeholder="e.g. 14 MG Road, opposite City Mall, near the metro station" {...register('lossLocation')} />
                </FormField>
                <FormField label="Country" error={errors.lossCountry?.message} required>
                  <Controller
                    control={control}
                    name="lossCountry"
                    render={({ field }) => (
                      <CountrySelect
                        id="lossCountry"
                        value={field.value}
                        onChange={async (name, country) => {
                          field.onChange(name)
                          await applyCountryChange({ countries, name, country, form: { getValues, setValue }, dialTouched })
                        }}
                      />
                    )}
                  />
                </FormField>
                {states.length > 0 && (
                  <FormField label={stateLabel}>
                    <Controller
                      control={control}
                      name="lossState"
                      render={({ field }) => (
                        <StateSelect
                          id="lossState"
                          label={stateLabel}
                          states={states}
                          value={field.value}
                          onChange={async (name, state) => {
                            field.onChange(name)
                            // Keep the city only if it is in the chosen state.
                            const city = getValues('lossCity')
                            if (city && state && !(await loadCities(countryIso, state.isoCode)).some((c) => c.toLowerCase() === city.trim().toLowerCase())) setValue('lossCity', '', { shouldDirty: true })
                          }}
                        />
                      )}
                    />
                  </FormField>
                )}
                <FormField label="City" error={errors.lossCity?.message} required>
                  <Controller
                    control={control}
                    name="lossCity"
                    render={({ field }) => (
                      <CitySelect id="lossCity" country={watch('lossCountry')} stateCode={selectedState?.isoCode ?? null} value={field.value} onChange={(v) => { field.onChange(v); field.onBlur() }} />
                    )}
                  />
                </FormField>
                <FormField
                  label={isMedicalClaim ? medicalLabels.description : 'Loss description'}
                  error={errors.lossDescription?.message}
                  hint={
                    isMedicalClaim
                      ? 'Describe the illness or injury, symptoms, medical consultation and treatment received.'
                      : 'Describe the sequence of events, any people involved and any reports made.'
                  }
                  required
                  className="sm:col-span-2"
                >
                                  <Textarea className="min-h-32" {...register('lossDescription')} />
                                </FormField>
                              </div>
                            )}

                            {step === 3 && (
                              <div className="grid gap-4 sm:grid-cols-2">
                                <h2 className="text-lg font-semibold sm:col-span-2">
                  {isMedicalClaim ? medicalLabels.detailsHeading : 'Loss details'}
                </h2>
                                <FormField
                  label={isMedicalClaim ? medicalLabels.amount : 'Estimated loss amount (₹)'}
                  error={errors.estimatedLoss?.message}
                  hint={policy ? `Sum insured ${formatMoney(policy.sum_insured)} · deductible ${formatMoney(policy.deductible)}` : undefined}
                  required
                >
                                  <Input type="number" min="0" step="0.01" inputMode="decimal" {...register('estimatedLoss')} />
                                </FormField>
                  <FormField
                label={isMedicalClaim ? 'Patient Name' : 'Affected property or asset'}
                error={errors.affectedAsset?.message}
                hint={
                  isMedicalClaim
                    ? 'Enter the name of the patient receiving medical treatment.'
                    : 'This property is linked to your selected insurance policy and cannot be changed.'
                }
                required
              >
                <Input
                  {...register('affectedAsset')}
                  readOnly={!isMedicalClaim}
                  placeholder={isMedicalClaim ? 'Enter patient name' : ''}
                  className={!isMedicalClaim ? 'cursor-not-allowed bg-muted' : ''}
                />
              </FormField>
              </div>
            )}

            {step === 4 && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold">{isMedicalClaim ? medicalLabels.documentsHeading : 'Supporting documents'}</h2>
                    <p className="text-sm text-muted-foreground">  {isMedicalClaim
                      ? 'Upload medical reports, prescriptions, hospital bills and other documents related to the treatment.'
                      : 'Upload each required document to continue. You can add other supporting documents too.'}</p>
                  </div>
                  <Button type="button" onClick={() => setUploadOpen(true)} disabled={!draftId}>
                    <Upload /> Upload document
                  </Button>
                </div>
                <RequiredDocumentsChecklist required={required} documents={documents} />
                <DraftDocumentsList
                  documents={documents}
                  uploads={draftUploads.uploads}
                  removingIds={draftUploads.removingIds}
                  onCancelUpload={draftUploads.cancelUpload}
                  onRemoveDocument={draftUploads.removeDocument}
                />
              </div>
            )}

            {step === 5 && (
              <div className="grid gap-4 sm:grid-cols-2">
                <h2 className="text-lg font-semibold sm:col-span-2">How can we reach you?</h2>
                <FormField label="Contact name" error={errors.contactName?.message} required>
                  <Input autoComplete="name" {...register('contactName')} />
                </FormField>
                <FormField label="Mobile number" error={errors.contactPhone?.message} required>
                  <Controller control={control} name="contactPhone" render={({ field }) => <PhoneField id="contactPhone" value={field.value} onChange={field.onChange} onDialChange={() => { dialTouched.current = true }} invalid={Boolean(errors.contactPhone)} />} />
                </FormField>
                <FormField label="Email" error={errors.contactEmail?.message} required className="sm:col-span-2">
                  <Input type="email" autoComplete="email" {...register('contactEmail')} />
                </FormField>
              </div>
            )}

            {step === 6 && (
              <div className="space-y-5">
                <h2 className="text-lg font-semibold">Review and submit</h2>
                <div className="rounded-xl border p-4">
                  <KeyValue
                    items={[
                      { label: 'Policy', value: `${values.policyNumber} · ${policy ? POLICY_TYPE_LABELS[policy.policy_type] : ''}` },
                      { label: 'Insured name', value: values.insuredName },
                      {
                        label: isMedicalClaim ? medicalLabels.incidentSummary : 'Loss',
                        value: `${values.lossType === 'MEDICAL_ABROAD'
                          ? 'Emergency medical treatment overseas'
                          : humanize(values.lossType)} · ${formatDateTime(values.lossDate)}`,
                      },
                                            { label: 'Location', value: [values.lossLocation, values.lossCity, values.lossCountry].filter(Boolean).join(', ') },
                                            { label: 'Description', value: values.lossDescription, wide: true },
                                            {
                        label: isMedicalClaim ? medicalLabels.estimatedAmount : 'Estimated loss',
                        value: formatMoney(values.estimatedLoss),
                      },
                                            {
                        label: isMedicalClaim ? medicalLabels.asset : 'Affected asset',
                        value: values.affectedAsset,
                      },
                                            { label: 'Documents', value: `${documents.length} uploaded` },
                                            { label: 'Contact', value: `${values.contactName} · ${values.contactPhone} · ${values.contactEmail}`, wide: true },
                                          ]}
                  />
                </div>
                {missingDocs.length > 0 && (
                  <p className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" /> Some required documents are missing. You can submit now, but we will ask for them before assessing your claim.
                  </p>
                )}
                <div className="rounded-xl border bg-muted/40 p-4">
                  <div className="flex items-start gap-3">
                    <Controller control={control} name="declarationAccepted" render={({ field }) => <Checkbox id="declaration" checked={field.value} onCheckedChange={(v) => field.onChange(v === true)} className="mt-0.5" />} />
                    <label htmlFor="declaration" className="text-sm leading-relaxed">
                      I declare that the information provided is true and complete to the best of my knowledge. I understand that providing false information may invalidate my claim, and I consent to HarborPoint processing my personal data and contacting third parties to assess this claim.
                    </label>
                  </div>
                  {errors.declarationAccepted && <p className="mt-2 text-sm font-medium text-destructive" role="alert">{errors.declarationAccepted.message}</p>}
                </div>
              </div>
            )}
          </motion.div>
        </AnimatePresence>

        {eligibility && step <= 3 && (
          <div className={cn('mt-4 flex items-start gap-2 rounded-lg p-3 text-sm', eligibility.eligible ? 'bg-emerald-50 text-emerald-900' : 'bg-red-50 text-red-900')} role="status">
            {eligibility.eligible ? <ShieldCheck className="mt-0.5 size-4 shrink-0" /> : <XCircle className="mt-0.5 size-4 shrink-0" />}
            <span>{eligibility.eligible ? 'Policy checks passed for the details entered so far.' : `Policy check: ${eligibility.reasons.join('; ')}`}</span>
          </div>
        )}

        {step === 4 && missingDocs.length > 0 && (
          <p className="mt-4 flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900" role="status">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>Upload {missingDocs.map((c) => humanize(c).toLowerCase()).join(', ')} to continue.</span>
          </p>
        )}

        <div className="mt-6 flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex gap-2">
            {step > 1 && (
              <Button type="button" variant="outline" onClick={() => setStep(step - 1)}>
                <ArrowLeft /> Back
              </Button>
            )}
            {draftId && (
              <Button type="button" variant="destructive-outline" onClick={() => setDiscardOpen(true)}>
                <Trash2 /> Discard draft
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => saveDraft(step)} loading={saving} disabled={!policyNumber}>
              <Save /> Save draft
            </Button>
            {step < 6 ? (
              <Button type="button" onClick={goNext} loading={saving} disabled={step === 4 && missingDocs.length > 0} title={step === 4 && missingDocs.length > 0 ? 'Upload the required documents to continue' : undefined}>
                Continue <ArrowRight />
              </Button>
            ) : (
              <Button type="button" variant="accent" onClick={() => submit(false)} loading={submitting}>
                <Send /> Submit claim
              </Button>
            )}
          </div>
        </div>
      </form>

      {draftId && (
        <UploadDocumentDialog
          open={uploadOpen}
          onOpenChange={setUploadOpen}
          claimId={draftId}
          customer
          requiredDocTypes={required}
          // Types already uploading are taken too, so the same slot is not filled twice.
          uploadedDocuments={[...documents, ...draftUploads.uploads.filter((u) => u.status === 'UPLOADING').map((u) => ({ doc_type: u.docType, status: 'UPLOADING' }))]}
          onSubmitFile={draftUploads.startUpload}
        />
      )}

      <Dialog open={Boolean(duplicate)} onOpenChange={(o) => !o && setDuplicate(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Is this a separate incident?</DialogTitle>
            <DialogDescription>You already have a claim on this policy for a similar incident around the same time. Submitting twice for the same event can delay processing.</DialogDescription>
          </DialogHeader>
          <ul className="space-y-2">
            {duplicate?.map((d) => (
              <li key={d.id} className="flex items-center justify-between rounded-lg border p-3 text-sm">
                <span>
                  <strong>{d.claim_number}</strong> · {formatDateTime(d.loss_date)} · {formatMoney(d.estimated_loss)}
                </span>
                <span className="text-xs text-muted-foreground">{d.status_label}</span>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => navigate(`/customer/claims/${duplicate[0].id}`)}>
              View existing claim
            </Button>
            <Button
              variant="accent"
              loading={submitting}
              onClick={async () => {
                setDuplicate(null)
                await submit(true)
              }}
            >
              <CheckCircle2 /> Yes, submit separate claim
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title="Discard this draft?"
        description="The draft will be withdrawn and cannot be submitted."
        variant="destructive"
        confirmLabel="Discard draft"
        onConfirm={async () => {
          try {
            await claimsService.discardDraft(draftId)
            toast.success('Draft discarded')
            navigate('/customer/claims', { replace: true })
            return true
          } catch (err) {
            toast.error(err.message)
            return false
          }
        }}
      />
    </div>
  )
}



