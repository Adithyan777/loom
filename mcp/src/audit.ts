import { z } from 'zod';
import neo4j, { type Driver } from 'neo4j-driver';
import { getDriver } from './neo4j.js';
import { NODE_LABELS, vectorIndexFor } from './schema.js';
import { decayedMastery } from './mastery.js';

// ----------------------------------------------------------------------------
// Input schema
// ----------------------------------------------------------------------------

export const AuditGraphInput = z.object({
  limit_per_check: z.number().int().min(1).max(50).default(10),
  duplicate_threshold: z.number().min(0.5).max(1).default(0.92),
  stale_mastery_threshold: z.number().min(0).max(1).default(0.7),
  stale_decayed_below: z.number().min(0).max(1).default(0.4),
});
export type AuditGraphInput = z.infer<typeof AuditGraphInput>;

// ----------------------------------------------------------------------------
// Output shape
// ----------------------------------------------------------------------------

export interface AuditFinding {
  check:
    | 'orphans'
    | 'stale_but_high'
    | 'embedding_duplicates'
    | 'empty_summaries'
    | 'open_confusions';
  severity: 'high' | 'medium' | 'low';
  count: number;
  examples: Array<Record<string, unknown>>;
  suggested_fix: string;
}

export interface AuditGraphResult {
  ts: string;
  total_findings: number;
  findings: AuditFinding[];
}

const PRIORITY: AuditFinding['check'][] = [
  'open_confusions',
  'stale_but_high',
  'embedding_duplicates',
  'orphans',
  'empty_summaries',
];

// ----------------------------------------------------------------------------
// Main entry
// ----------------------------------------------------------------------------

export async function auditGraph(input: AuditGraphInput): Promise<AuditGraphResult> {
  const driver = getDriver();
  const findings: AuditFinding[] = [
    await checkOpenConfusions(driver, input.limit_per_check),
    await checkStaleHigh(driver, input),
    await checkDuplicates(driver, input),
    await checkOrphans(driver, input.limit_per_check),
    await checkEmptySummaries(driver, input.limit_per_check),
  ];
  findings.sort((a, b) => PRIORITY.indexOf(a.check) - PRIORITY.indexOf(b.check));
  return {
    ts: new Date().toISOString(),
    total_findings: findings.reduce((acc, f) => acc + f.count, 0),
    findings,
  };
}

// ----------------------------------------------------------------------------
// Individual checks
// ----------------------------------------------------------------------------

async function checkOrphans(driver: Driver, limit: number): Promise<AuditFinding> {
  const session = driver.session();
  try {
    const examplesRes = await session.run(
      `MATCH (c:${NODE_LABELS.Concept})
       WHERE c.deleted_at IS NULL
         AND NOT (c)-[:LINKED_TO|USES_ANALOGY|FOR_CONCEPT|CONFUSED_WITH|PREREQUISITE_OF|USES_FRAME]-()
       RETURN c.id AS id, c.name AS name, c.mastery AS mastery, c.depth AS depth
       LIMIT $limit`,
      { limit: neo4j.int(limit) }
    );
    const examples = examplesRes.records.map((r) => ({
      id: r.get('id'),
      name: r.get('name'),
      mastery: r.get('mastery'),
      depth: r.get('depth'),
    }));
    const count = await countCypher(
      driver,
      `MATCH (c:${NODE_LABELS.Concept})
       WHERE c.deleted_at IS NULL
         AND NOT (c)-[:LINKED_TO|USES_ANALOGY|FOR_CONCEPT|CONFUSED_WITH|PREREQUISITE_OF|USES_FRAME]-()
       RETURN count(c) AS c`
    );
    return {
      check: 'orphans',
      severity: count > 5 ? 'medium' : 'low',
      count,
      examples,
      suggested_fix:
        'Run /correct soft_delete on truly stale ones, or revisit + /learn to add real edges.',
    };
  } finally {
    await session.close();
  }
}

async function checkStaleHigh(driver: Driver, input: AuditGraphInput): Promise<AuditFinding> {
  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (c:${NODE_LABELS.Concept})
       WHERE c.deleted_at IS NULL AND c.mastery >= $threshold
       RETURN c.id AS id, c.name AS name, c.mastery AS stored,
              c.depth AS depth, c.last_reinforced AS last`,
      { threshold: input.stale_mastery_threshold }
    );
    const stale: Array<{
      id: string;
      name: string;
      stored: number;
      decayed: number;
      depth: string;
      last_reinforced: string;
    }> = [];
    for (const r of res.records) {
      const stored = r.get('stored') as number;
      const last = r.get('last') as string;
      const decayed = decayedMastery(stored, last);
      if (decayed < input.stale_decayed_below) {
        stale.push({
          id: r.get('id') as string,
          name: r.get('name') as string,
          stored,
          decayed,
          depth: r.get('depth') as string,
          last_reinforced: last,
        });
      }
    }
    stale.sort((a, b) => b.stored - a.stored);
    return {
      check: 'stale_but_high',
      severity: stale.length > 0 ? 'medium' : 'low',
      count: stale.length,
      examples: stale.slice(0, input.limit_per_check),
      suggested_fix:
        'Run /review to reinforce; or /correct set_mastery if the decay is the truth.',
    };
  } finally {
    await session.close();
  }
}

async function checkEmptySummaries(driver: Driver, limit: number): Promise<AuditFinding> {
  const session = driver.session();
  try {
    const examplesRes = await session.run(
      `MATCH (c:${NODE_LABELS.Concept})
       WHERE c.deleted_at IS NULL AND (c.user_summary IS NULL OR c.user_summary = '')
       RETURN c.id AS id, c.name AS name
       LIMIT $limit`,
      { limit: neo4j.int(limit) }
    );
    const examples = examplesRes.records.map((r) => ({
      id: r.get('id'),
      name: r.get('name'),
    }));
    const count = await countCypher(
      driver,
      `MATCH (c:${NODE_LABELS.Concept})
       WHERE c.deleted_at IS NULL AND (c.user_summary IS NULL OR c.user_summary = '')
       RETURN count(c) AS c`
    );
    return {
      check: 'empty_summaries',
      severity: 'low',
      count,
      examples,
      suggested_fix:
        'Run /correct set_property to add a user_summary, or /learn again touching the concept.',
    };
  } finally {
    await session.close();
  }
}

async function checkDuplicates(
  driver: Driver,
  input: AuditGraphInput
): Promise<AuditFinding> {
  const session = driver.session();
  try {
    const all = await session.run(
      `MATCH (c:${NODE_LABELS.Concept})
       WHERE c.deleted_at IS NULL AND c.embedding IS NOT NULL
       RETURN c.id AS id, c.name AS name, c.embedding AS embedding`
    );
    const seen = new Set<string>();
    const pairs: Array<{
      a_id: string;
      a_name: string;
      b_id: string;
      b_name: string;
      score: number;
    }> = [];
    for (const r of all.records) {
      const id = r.get('id') as string;
      const name = r.get('name') as string;
      const embedding = r.get('embedding') as number[];
      const top = await session.run(
        `CALL db.index.vector.queryNodes($idx, 2, $emb)
         YIELD node, score
         WITH node, score WHERE node.deleted_at IS NULL AND node.id <> $id
         RETURN node.id AS id, node.name AS name, score ORDER BY score DESC LIMIT 1`,
        { idx: vectorIndexFor(NODE_LABELS.Concept), emb: embedding, id }
      );
      const t = top.records[0];
      if (!t) continue;
      const score = t.get('score') as number;
      if (score < input.duplicate_threshold) continue;
      const otherId = t.get('id') as string;
      const key = [id, otherId].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({
        a_id: id,
        a_name: name,
        b_id: otherId,
        b_name: t.get('name') as string,
        score,
      });
    }
    pairs.sort((a, b) => b.score - a.score);
    return {
      check: 'embedding_duplicates',
      severity: pairs.length > 0 ? 'high' : 'low',
      count: pairs.length,
      examples: pairs.slice(0, input.limit_per_check),
      suggested_fix:
        'For each pair: if truly the same, soft_delete one and re-/learn with the survivor. Merge action not yet exposed.',
    };
  } finally {
    await session.close();
  }
}

async function checkOpenConfusions(
  driver: Driver,
  limit: number
): Promise<AuditFinding> {
  const session = driver.session();
  try {
    const examplesRes = await session.run(
      `MATCH (c:${NODE_LABELS.Confusion})
       WHERE c.deleted_at IS NULL AND coalesce(c.status, 'open') = 'open'
       RETURN c.id AS id, c.what_went_wrong AS what_went_wrong, c.first_seen AS first_seen
       ORDER BY c.first_seen DESC
       LIMIT $limit`,
      { limit: neo4j.int(limit) }
    );
    const examples = examplesRes.records.map((r) => ({
      id: r.get('id'),
      what_went_wrong: r.get('what_went_wrong'),
      first_seen: r.get('first_seen'),
    }));
    const count = await countCypher(
      driver,
      `MATCH (c:${NODE_LABELS.Confusion})
       WHERE c.deleted_at IS NULL AND coalesce(c.status, 'open') = 'open'
       RETURN count(c) AS c`
    );
    return {
      check: 'open_confusions',
      severity: count > 3 ? 'high' : count > 0 ? 'medium' : 'low',
      count,
      examples,
      suggested_fix:
        'Run /review on the related concept; or /correct set_property to mark status=resolved if the confusion is gone.',
    };
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

async function countCypher(driver: Driver, cypher: string): Promise<number> {
  const session = driver.session();
  try {
    const res = await session.run(cypher);
    const v = res.records[0]?.get('c');
    if (typeof v === 'number') return v;
    if (v && typeof (v as { toNumber?: () => number }).toNumber === 'function') {
      return (v as { toNumber: () => number }).toNumber();
    }
    return 0;
  } finally {
    await session.close();
  }
}
