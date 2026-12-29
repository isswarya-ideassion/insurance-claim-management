import { describe, expect, it } from 'vitest'
import { ROLES } from '../../../shared/constants.js'
import { autoAssignTask, closeHandoffTasks, selectLeastLoaded } from '../../src/services/autoAssign.service.js'

const person = (id, name, load, extra = {}) => ({ id, full_name: name, is_active: true, load, lastAssignedAt: null, limit: null, ...extra })

describe('selectLeastLoaded', () => {
  it('picks the lowest load', () => {
    const pick = selectLeastLoaded([person('a', 'Adam', 5), person('b', 'Amara', 2), person('c', 'Alex', 9)])
    expect(pick.id).toBe('b')
  })

  it('breaks ties by least recently assigned (never assigned first), then lowest id', () => {
    const t = (s) => new Date(s)
    expect(selectLeastLoaded([person('a', 'A', 2, { lastAssignedAt: t('2026-12-29T10:00Z') }), person('b', 'B', 2, { lastAssignedAt: t('2026-12-29T08:00Z') })]).id).toBe('b')
    expect(selectLeastLoaded([person('a', 'A', 2, { lastAssignedAt: t('2026-12-29T10:00Z') }), person('b', 'B', 2)]).id).toBe('b')
    expect(selectLeastLoaded([person('z', 'Z', 1), person('m', 'M', 1), person('c', 'C', 1)]).id).toBe('c')
  })

  it('is deterministic whatever the input order', () => {
    const list = [person('b', 'B', 3), person('a', 'A', 3), person('c', 'C', 3)]
    expect(selectLeastLoaded(list).id).toBe(selectLeastLoaded([...list].reverse()).id)
  })

  it('skips inactive users', () => {
    expect(selectLeastLoaded([person('a', 'A', 0, { is_active: false }), person('b', 'B', 4)]).id).toBe('b')
  })

  it('applies separation of duties through excludeUserIds (maker, approver, requester, claimant)', () => {
    const list = [person('maker', 'Maker', 0), person('approver', 'Approver', 1), person('other', 'Other', 7)]
    expect(selectLeastLoaded(list, { excludeUserIds: ['maker', null, undefined] }).id).toBe('approver')
    expect(selectLeastLoaded(list, { excludeUserIds: ['maker', 'approver'] }).id).toBe('other')
    expect(selectLeastLoaded(list, { excludeUserIds: ['maker', 'approver', 'other'] })).toBeNull()
  })

  it('keeps only managers whose approval limit covers the amount', () => {
    const maria = person('maria', 'Maria', 0, { limit: 50_000 })
    const sam = person('sam', 'Sam', 6, { limit: 250_000 })
    const noLimit = person('x', 'X', 0, { limit: null })
    expect(selectLeastLoaded([maria, sam, noLimit], { requiredAmount: 12_000 }).id).toBe('maria')
    expect(selectLeastLoaded([maria, sam, noLimit], { requiredAmount: 65_000 }).id).toBe('sam')
    expect(selectLeastLoaded([maria, sam, noLimit], { requiredAmount: 50_000 }).id).toBe('maria')
    expect(selectLeastLoaded([maria, sam], { requiredAmount: 300_000 })).toBeNull()
  })
})

/** A just-big-enough in-memory stand-in for the transaction object. */
function fakeTx({ users, openTasks = [] }) {
  const calls = { tasks: [], notifications: [], audits: [], updates: [] }
  const t = {
    calls,
    async query(sql, params) {
      if (sql.includes('effective_limit')) return [{ amount: users.find((u) => u.id === params[0])?.limit ?? null }]
      if (sql.includes('from public.users u')) return users.map((u) => ({ id: u.id, full_name: u.full_name, is_active: true, load: u.load, last_assigned_at: null }))
      return []
    },
    async findOne(table, where) {
      if (table === 'tasks') return openTasks.find((k) => k.source_stage === where.source_stage) ?? null
      return null
    },
    async insert(table, row) {
      const rows = Array.isArray(row) ? row : [row]
      if (table === 'tasks') calls.tasks.push(...rows)
      if (table === 'notifications') calls.notifications.push(...rows)
      if (table === 'audit_logs') calls.audits.push(...rows)
      return Array.isArray(row) ? rows.map((r, i) => ({ id: `row${i}`, ...r })) : { id: 'row', ...row }
    },
    async update(table, where, patch) {
      calls.updates.push({ table, where, patch })
    },
    afterCommit() {},
  }
  return t
}
const ctx = { actor: { id: 'u-actor', requestId: 'r1' }, email: { name: 'disabled' }, db: {} }
const claim = { id: 'c1', claim_number: 'HP-2026-1', customer_id: 'alice', segment: 'PERSONAL', priority: 'MEDIUM' }

describe('autoAssignTask', () => {
  it('assigns the least-loaded eligible person, records the audit reason and notifies them', async () => {
    const t = fakeTx({ users: [{ id: 'carlos', full_name: 'Carlos Mendes', load: 2 }, { id: 'rosa', full_name: 'Rosa Lindqvist', load: 1 }] })
    const result = await autoAssignTask(ctx, t, claim, { stage: 'COMPLIANCE_REVIEW', role: ROLES.COMPLIANCE_SECURITY, title: 'Compliance review required' })
    expect(result.assigneeId).toBe('rosa')
    expect(t.calls.tasks[0]).toMatchObject({ owner_user_id: 'rosa', type: 'HANDOFF', source_stage: 'COMPLIANCE_REVIEW' })
    expect(t.calls.audits[0]).toMatchObject({ action: 'CLAIM_AUTO_ASSIGNED' })
    expect(t.calls.audits[0].metadata.reason).toBe('Auto-assigned to Rosa Lindqvist (Compliance & Security) — lowest active load: 1')
    expect(t.calls.notifications.some((n) => n.recipient_id === 'rosa')).toBe(true)
  })

  it('never picks the claimant or an excluded preparer/approver', async () => {
    const t = fakeTx({ users: [{ id: 'alice', full_name: 'Alice', load: 0 }, { id: 'priya', full_name: 'Priya', load: 0 }, { id: 'paul', full_name: 'Paul', load: 4 }] })
    const result = await autoAssignTask(ctx, t, claim, { stage: 'PAYMENT_PENDING', role: ROLES.PAYMENT_OPERATOR, title: 'Payment ready', excludeUserIds: ['priya'] })
    expect(result.assigneeId).toBe('paul')
  })

  it('filters managers by approval limit (Maria 50k skipped for a 65k claim)', async () => {
    const t = fakeTx({ users: [{ id: 'maria', full_name: 'Maria Gonzalez', load: 0, limit: 50_000 }, { id: 'sam', full_name: 'Samuel Reed', load: 3, limit: 250_000 }] })
    const result = await autoAssignTask(ctx, t, claim, {
      stage: 'SETTLEMENT_APPROVAL', role: ROLES.OPS_MANAGER, title: 'Settlement approval', limit: { type: 'SETTLEMENT', segment: 'PERSONAL', coverageLine: '*' }, requiredAmount: 65_000,
    })
    expect(result.assigneeId).toBe('sam')
  })

  it('keeps an existing assignee for the stage instead of assigning again', async () => {
    const t = fakeTx({ users: [{ id: 'rosa', full_name: 'Rosa', load: 0 }], openTasks: [{ source_stage: 'COMPLIANCE_REVIEW', owner_user_id: 'carlos' }] })
    const result = await autoAssignTask(ctx, t, claim, { stage: 'COMPLIANCE_REVIEW', role: ROLES.COMPLIANCE_SECURITY, title: 'x' })
    expect(result).toMatchObject({ assigneeId: 'carlos', preserved: true })
    expect(t.calls.tasks).toHaveLength(0)
  })

  it('does not throw when nobody is eligible: returns null and tells the Claims Managers', async () => {
    const t = fakeTx({ users: [{ id: 'alice', full_name: 'Alice', load: 0 }] })
    t.query = async (sql) => (sql.includes('from public.users u') ? [{ id: 'alice', full_name: 'Alice', is_active: true, load: 0, last_assigned_at: null }] : [{ id: 'maria' }])
    const result = await autoAssignTask(ctx, t, claim, { stage: 'COMPLIANCE_REVIEW', role: ROLES.COMPLIANCE_SECURITY, title: 'x' })
    expect(result).toBeNull()
    expect(t.calls.tasks).toHaveLength(0)
  })
})

describe('closeHandoffTasks', () => {
  it('finishes only the open handoff tasks of the stage the claim left', async () => {
    const t = fakeTx({ users: [] })
    await closeHandoffTasks(t, 'c1', { stage: 'COMPLIANCE_REVIEW', actorId: 'u1' })
    expect(t.calls.updates[0].where).toMatchObject({ claim_id: 'c1', type: 'HANDOFF', source_stage: 'COMPLIANCE_REVIEW' })
    expect(t.calls.updates[0].patch).toMatchObject({ status: 'DONE', completed_by: 'u1' })
  })
})
