import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Driver } from 'neo4j-driver';
import { getDriver } from './neo4j.js';
import { NODE_LABELS, DEPTH_ORDER, type Depth } from './schema.js';

// ----------------------------------------------------------------------------
// Input schema
// ----------------------------------------------------------------------------

const DepthSchema = z.enum(DEPTH_ORDER);

const NodeRefSchema = z.union([
  z.object({ label: z.string(), id: z.string().uuid() }),
  z.object({ label: z.string(), name: z.string() }),
]);

export const CorrectUserModelInput = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('reset_mastery'),
    target: NodeRefSchema,
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal('set_mastery'),
    target: NodeRefSchema,
    value: z.object({
      mastery: z.number().min(0).max(1),
      depth: DepthSchema.optional(),
    }),
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal('set_property'),
    target: NodeRefSchema,
    value: z.object({
      prop: z.string().min(1),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    }),
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal('soft_delete'),
    target: NodeRefSchema,
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal('set_preference'),
    target: z.object({ dimension: z.string().min(1) }),
    value: z.object({
      value: z.string().min(1),
      confidence: z.number().min(0).max(1).default(0.8),
    }),
    reason: z.string().min(1),
  }),
]);
export type CorrectUserModelInput = z.infer<typeof CorrectUserModelInput>;

// ----------------------------------------------------------------------------
// Output
// ----------------------------------------------------------------------------

export type CorrectUserModelResult =
  | { status: 'applied'; action: string; affected_id?: string; details?: Record<string, unknown> }
  | { status: 'failed'; action: string; reason: string };

// ----------------------------------------------------------------------------
// Disallow-list for set_property — protect structural / managed fields
// ----------------------------------------------------------------------------

const RESERVED_PROPS = new Set([
  'id',
  'embedding',
  'mastery',
  'depth',
  'last_reinforced',
  'first_seen',
  'deleted_at',
  'deleted_reason',
]);

// ----------------------------------------------------------------------------
// Main entry
// ----------------------------------------------------------------------------

export async function correctUserModel(
  input: CorrectUserModelInput
): Promise<CorrectUserModelResult> {
  const driver = getDriver();
  const nowIso = new Date().toISOString();

  switch (input.action) {
    case 'reset_mastery':
      return resetMastery(driver, input.target, input.reason, nowIso);
    case 'set_mastery':
      return setMastery(driver, input.target, input.value, input.reason, nowIso);
    case 'set_property':
      return setProperty(driver, input.target, input.value, input.reason);
    case 'soft_delete':
      return softDelete(driver, input.target, input.reason, nowIso);
    case 'set_preference':
      return setPreference(driver, input.target.dimension, input.value, input.reason, nowIso);
  }
}

// ----------------------------------------------------------------------------
// Actions
// ----------------------------------------------------------------------------

type NodeRef = z.infer<typeof NodeRefSchema>;

async function resolveNode(driver: Driver, ref: NodeRef): Promise<string | null> {
  const session = driver.session();
  try {
    const key = 'id' in ref ? 'id' : 'name';
    const res = await session.run(
      `MATCH (n:${ref.label}) WHERE n.${key} = $val AND n.deleted_at IS NULL
       RETURN n.id AS id LIMIT 1`,
      { val: 'id' in ref ? ref.id : ref.name }
    );
    return (res.records[0]?.get('id') as string | undefined) ?? null;
  } finally {
    await session.close();
  }
}

async function resetMastery(
  driver: Driver,
  ref: NodeRef,
  reason: string,
  nowIso: string
): Promise<CorrectUserModelResult> {
  if (ref.label !== NODE_LABELS.Concept) {
    return {
      status: 'failed',
      action: 'reset_mastery',
      reason: `reset_mastery only applies to ${NODE_LABELS.Concept}`,
    };
  }
  const id = await resolveNode(driver, ref);
  if (!id) return { status: 'failed', action: 'reset_mastery', reason: 'node not found' };
  const session = driver.session();
  try {
    await session.run(
      `MATCH (c:${NODE_LABELS.Concept} {id: $id})
       SET c.mastery = 0, c.depth = 'NONE', c.last_reinforced = $now`,
      { id, now: nowIso }
    );
    await logCorrection(driver, id, 'reset_mastery', reason, nowIso);
    return {
      status: 'applied',
      action: 'reset_mastery',
      affected_id: id,
      details: { mastery: 0, depth: 'NONE' },
    };
  } finally {
    await session.close();
  }
}

async function setMastery(
  driver: Driver,
  ref: NodeRef,
  value: { mastery: number; depth?: Depth },
  reason: string,
  nowIso: string
): Promise<CorrectUserModelResult> {
  if (ref.label !== NODE_LABELS.Concept) {
    return {
      status: 'failed',
      action: 'set_mastery',
      reason: `set_mastery only applies to ${NODE_LABELS.Concept}`,
    };
  }
  const id = await resolveNode(driver, ref);
  if (!id) return { status: 'failed', action: 'set_mastery', reason: 'node not found' };
  const session = driver.session();
  try {
    await session.run(
      `MATCH (c:${NODE_LABELS.Concept} {id: $id})
       SET c.mastery = $mastery,
           c.depth = coalesce($depth, c.depth),
           c.last_reinforced = $now`,
      { id, mastery: value.mastery, depth: value.depth ?? null, now: nowIso }
    );
    await logCorrection(driver, id, 'set_mastery', reason, nowIso);
    return {
      status: 'applied',
      action: 'set_mastery',
      affected_id: id,
      details: { mastery: value.mastery, depth: value.depth },
    };
  } finally {
    await session.close();
  }
}

async function setProperty(
  driver: Driver,
  ref: NodeRef,
  value: { prop: string; value: string | number | boolean | null },
  reason: string
): Promise<CorrectUserModelResult> {
  if (RESERVED_PROPS.has(value.prop)) {
    return {
      status: 'failed',
      action: 'set_property',
      reason: `property '${value.prop}' is reserved; use a dedicated action`,
    };
  }
  const id = await resolveNode(driver, ref);
  if (!id) return { status: 'failed', action: 'set_property', reason: 'node not found' };
  const session = driver.session();
  try {
    await session.run(
      `MATCH (n:${ref.label} {id: $id}) SET n.\`${value.prop}\` = $val`,
      { id, val: value.value }
    );
    await logCorrection(driver, id, `set_property:${value.prop}`, reason, new Date().toISOString());
    return {
      status: 'applied',
      action: 'set_property',
      affected_id: id,
      details: { prop: value.prop, value: value.value },
    };
  } finally {
    await session.close();
  }
}

async function softDelete(
  driver: Driver,
  ref: NodeRef,
  reason: string,
  nowIso: string
): Promise<CorrectUserModelResult> {
  const id = await resolveNode(driver, ref);
  if (!id) return { status: 'failed', action: 'soft_delete', reason: 'node not found' };
  const session = driver.session();
  try {
    await session.run(
      `MATCH (n:${ref.label} {id: $id})
       SET n.deleted_at = $now, n.deleted_reason = $reason`,
      { id, now: nowIso, reason }
    );
    return { status: 'applied', action: 'soft_delete', affected_id: id, details: { reason } };
  } finally {
    await session.close();
  }
}

async function setPreference(
  driver: Driver,
  dimension: string,
  value: { value: string; confidence: number },
  reason: string,
  nowIso: string
): Promise<CorrectUserModelResult> {
  const session = driver.session();
  try {
    const r = await session.run(
      `MERGE (p:${NODE_LABELS.Preference} {dimension: $dimension})
       ON CREATE SET p.id = $id, p.deleted_at = null
       SET p.value = $value,
           p.confidence = $confidence,
           p.last_updated = $now,
           p.last_reason = $reason
       RETURN p.id AS id`,
      {
        dimension,
        id: randomUUID(),
        value: value.value,
        confidence: value.confidence,
        now: nowIso,
        reason,
      }
    );
    const id = r.records[0]?.get('id') as string;
    return {
      status: 'applied',
      action: 'set_preference',
      affected_id: id,
      details: { dimension, value: value.value, confidence: value.confidence },
    };
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Correction log (audit trail of user-driven corrections, separate from signals)
// ----------------------------------------------------------------------------

async function logCorrection(
  driver: Driver,
  nodeId: string,
  action: string,
  reason: string,
  nowIso: string
): Promise<void> {
  const session = driver.session();
  try {
    await session.run(
      `CREATE (c:Correction {
         id: $cid, ts: $now, target_id: $nid, action: $action, reason: $reason
       })`,
      { cid: randomUUID(), now: nowIso, nid: nodeId, action, reason }
    );
  } finally {
    await session.close();
  }
}
