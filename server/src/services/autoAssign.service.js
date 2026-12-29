import { ACTIVE_STATUSES, OPEN_TASK_STATUSES, ROLES, STATUS_LABELS } from '../../../shared/constants.js'
import { logger } from '../config/logger.js'
import { hoursFromNow } from '../utils/format.js'
import { recordAudit } from './audit.service.js'
import { effectiveLimit, slaHours } from './config.service.js'
import { claimLink, notify, userIdsWithRole } from './notification.service.js'

/*
 * Load-balanced auto-assignment on every stage handoff.
 *
 * One selector (`selectLeastLoaded`, pure) ranks candidates; one loader
 * (`loadCandidates`) reads them from the database; `autoAssign*` apply the
 * choice inside the caller's transaction (the claim row is already locked by
 * the transition, so two handoffs cannot pick from the same stale picture).
 *
 * Stages that already have a column on the claim keep using it
 * (assigned_reviewer_id, assigned_adjuster_id, claim_assignments). Stages that
 * only have a role queue (manager approvals, compliance, payment, closure) get
 * an open HANDOFF task owned by the chosen person, which is what "My Tasks"
 * and the queues read. Such tasks are closed when the claim leaves the stage.
 *
 * Switched off with AUTO_ASSIGN_ON_HANDOFF=false.
 */

export const HANDOFF_TASK_TYPE = 'HANDOFF'
const SYSTEM = { id: null, type: 'SYSTEM', roles: ['SYSTEM'] }
const ACTIVE = [...ACTIVE_STATUSES, 'ON_HOLD']

export const autoAssignEnabled = (ctx) => ctx?.config?.AUTO_ASSIGN_ON_HANDOFF !== false

const TEAM_LABELS = {
  [ROLES.CLAIMS_OPS_MANAGER]: 'Claims Operations',
  [ROLES.DOCUMENT_REVIEWER]: 'Document Review Team',
  [ROLES.ADJUSTER]: 'Adjuster Team',
  [ROLES.OPS_MANAGER]: 'Claims Managers',
  [ROLES.COMPLIANCE_SECURITY]: 'Compliance & Security',
  [ROLES.PAYMENT_OPERATOR]: 'Payments Team',
}

/**
 * Picks the eligible candidate with the lowest load. Candidates are
 * { id, full_name, is_active, load, lastAssignedAt, limit }. Ties go to whoever
 * was assigned least recently (never assigned first), then the lowest id, so
 * the choice is deterministic. `requiredAmount` keeps only people whose
 * approval `limit` covers it. Returns the candidate or null.
 */
export function selectLeastLoaded(candidates, { excludeUserIds = [], requiredAmount = null } = {}) {
  const excluded = new Set(excludeUserIds.filter(Boolean))
  const eligible = candidates.filter(
    (c) => c.is_active !== false && !excluded.has(c.id) && (requiredAmount == null || (c.limit != null && Number(c.limit) >= Number(requiredAmount))),
  )
  const when = (c) => (c.lastAssignedAt ? new Date(c.lastAssignedAt).getTime() : -Infinity)
  eligible.sort((a, b) => a.load - b.load || when(a) - when(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return eligible[0] ?? null
}

/**
 * Active holders of `role` with their current load: claims they own in
 * `claimColumn` (when the stage has one) plus open tasks, and when they were
 * last given work. `limit` ({ type, segment, coverageLine }) adds each
 * person's approval authority.
 */
export async function loadCandidates(t, { role, claimColumn = null, limit = null }) {
  const claimsLoad = claimColumn
    ? `(select count(*) from public.claims c where c.${claimColumn} = u.id and c.status = any($2::text[]))::int`
    : `(select count(*) from public.claims c where false and c.status = any($2::text[]))::int`
  const rows = await t.query(
    `select u.id, u.full_name, u.is_active,
            ${claimsLoad} + (select count(*) from public.tasks k where k.owner_user_id = u.id and k.status = any($3::text[]))::int as load,
            greatest(
              (select max(k.created_at) from public.tasks k where k.owner_user_id = u.id),
              (select max(a.assigned_at) from public.claim_assignments a where a.assignee_id = u.id)
            ) as last_assigned_at
       from public.users u
       join public.user_roles r on r.user_id = u.id and r.role_code = $1
      where u.is_active`,
    [role, ACTIVE, OPEN_TASK_STATUSES],
  )
  const out = []
  for (const r of rows) {
    out.push({
      id: r.id,
      full_name: r.full_name,
      is_active: r.is_active,
      load: r.load,
      lastAssignedAt: r.last_assigned_at,
      limit: limit ? await effectiveLimit(t, r.id, limit.type, limit.segment, limit.coverageLine) : null,
    })
  }
  return out
}

/** loadCandidates + selectLeastLoaded. */
export async function pickLeastLoaded(t, { role, claimColumn, limit, excludeUserIds = [], requiredAmount = null }) {
  return selectLeastLoaded(await loadCandidates(t, { role, claimColumn, limit }), { excludeUserIds, requiredAmount })
}

const reasonText = (pick, role) => `Auto-assigned to ${pick.full_name} (${TEAM_LABELS[role] || role}) — lowest active load: ${pick.load}`

async function audit(ctx, t, claim, { stage, role, pick, reason, extra = {} }) {
  await recordAudit(t, { ...SYSTEM, requestId: ctx.actor?.requestId }, {
    action: 'CLAIM_AUTO_ASSIGNED',
    entityType: 'claim',
    entityId: claim.id,
    claimId: claim.id,
    metadata: { stage, role, assigneeId: pick.id, assigneeName: pick.full_name, load: pick.load, reason, ...extra },
  })
}

/** Tells Claims Managers (once) that nobody could be picked, instead of failing the transition. */
async function noEligibleUser(ctx, t, claim, { stage, role, detail }) {
  logger.warn('auto-assignment found nobody eligible', { claimId: claim.id, stage, role })
  await notify(ctx, t, {
    recipientIds: await userIdsWithRole(t, ROLES.OPS_MANAGER),
    claimId: claim.id,
    type: 'TASK_ASSIGNED',
    title: `No eligible ${TEAM_LABELS[role] || role} user for ${claim.claim_number}`,
    message: `${STATUS_LABELS[stage] || stage} could not be auto-assigned: ${detail}. It waits in the ${TEAM_LABELS[role] || role} queue; assign it manually.`,
    link: claimLink(claim, false),
    email: false,
  })
  return null
}

/** Closes the HANDOFF tasks of the stage a claim has just left. */
export async function closeHandoffTasks(t, claimId, { stage = null, actorId = null } = {}) {
  const where = { claim_id: claimId, type: HANDOFF_TASK_TYPE, status: { in: OPEN_TASK_STATUSES } }
  if (stage) where.source_stage = stage
  await t.update('tasks', where, { status: 'DONE', completed_at: new Date(), completed_by: actorId })
}

/**
 * Task-based handoff: an open HANDOFF task owned by the least-loaded eligible
 * user. A person already holding an open task for this stage keeps it.
 */
export async function autoAssignTask(ctx, t, claim, { stage, role, title, description, link, excludeUserIds = [], limit = null, requiredAmount = null, blocking = false, slaStage = null, notifyType = 'TASK_ASSIGNED' }) {
  const existing = await t.findOne('tasks', { claim_id: claim.id, type: HANDOFF_TASK_TYPE, source_stage: stage, status: { in: OPEN_TASK_STATUSES } })
  if (existing?.owner_user_id) return { assigneeId: existing.owner_user_id, preserved: true }

  const exclude = [claim.customer_id, ...excludeUserIds]
  const pick = await pickLeastLoaded(t, { role, limit, excludeUserIds: exclude, requiredAmount })
  if (!pick) {
    return noEligibleUser(ctx, t, claim, {
      stage,
      role,
      detail: requiredAmount != null ? `no active user has an approval limit of at least ${requiredAmount}` : 'no active user holds the role who is allowed to take it',
    })
  }
  const reason = reasonText(pick, role)
  await t.insert('tasks', {
    claim_id: claim.id,
    title,
    description: `${description || ''}${description ? ' ' : ''}${reason}.`,
    type: HANDOFF_TASK_TYPE,
    owner_user_id: pick.id,
    owner_role: role,
    claimed_at: new Date(),
    source_stage: stage,
    priority: claim.priority,
    blocking,
    due_at: slaStage ? hoursFromNow((await slaHours(t, claim.segment, slaStage)) || 24) : null,
    created_by: null,
  })
  await audit(ctx, t, claim, { stage, role, pick, reason })
  await notify(ctx, t, {
    recipientIds: [pick.id],
    claimId: claim.id,
    type: notifyType,
    title,
    message: reason,
    link: link || claimLink(claim, false),
  })
  return { assigneeId: pick.id, preserved: false, pick }
}

const COLUMN = { DOCUMENT_REVIEWER: 'assigned_reviewer_id', ADJUSTER: 'assigned_adjuster_id' }

/**
 * Column-based handoff (Document Reviewer, Adjuster): records the claim
 * assignment like a manual one, sets the claim column and tells the assignee.
 * A claim that already has an active assignee in that role keeps them.
 */
export async function autoAssignClaimRole(ctx, t, claim, { stage, role, excludeUserIds = [] }) {
  const column = COLUMN[role]
  if (claim[column]) {
    const holder = await t.findById('users', claim[column])
    if (holder?.is_active) return { assigneeId: claim[column], preserved: true }
  }
  const pick = await pickLeastLoaded(t, { role, claimColumn: column, excludeUserIds: [claim.customer_id, ...excludeUserIds] })
  if (!pick) return noEligibleUser(ctx, t, claim, { stage, role, detail: 'no active user holds the role who is independent of this claim' })

  const reason = reasonText(pick, role)
  const current = await t.findOne('claim_assignments', { claim_id: claim.id, assignment_role: role, is_active: true })
  if (current) await t.updateById('claim_assignments', current.id, { is_active: false, ended_at: new Date() })
  const assignment = await t.insert('claim_assignments', { claim_id: claim.id, assignee_id: pick.id, assignment_role: role, assigned_by: null, reason })
  await t.updateById('claims', claim.id, { [column]: pick.id })
  if (role === 'DOCUMENT_REVIEWER') {
    await t.update('documents', { claim_id: claim.id, status: 'PENDING_REVIEW', reviewer_id: null }, { reviewer_id: pick.id, review_assigned_at: new Date() })
  }
  await audit(ctx, t, claim, { stage, role, pick, reason, extra: { assignmentId: assignment.id } })
  await notify(ctx, t, {
    recipientIds: [pick.id],
    claimId: claim.id,
    type: 'CLAIM_ASSIGNED',
    title: `Claim ${claim.claim_number} assigned to you`,
    message: reason,
    link: claimLink(claim, false),
  })
  return { assigneeId: pick.id, preserved: false, pick, assignment }
}
