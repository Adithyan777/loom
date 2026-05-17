import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Driver } from 'neo4j-driver';
import { getDriver } from './neo4j.js';
import { embed, embeddingText } from './embed.js';
import { dedupNode, type DedupResult } from './dedup.js';
import {
  EDGE_TYPES,
  DEPTH_ORDER,
  NODE_LABELS,
  type EdgeType,
  type Depth,
} from './schema.js';
import { applySignalDelta, maxDepth } from './mastery.js';

// ----------------------------------------------------------------------------
// Input schema
// ----------------------------------------------------------------------------

const DepthSchema = z.enum(DEPTH_ORDER);

const InputEpisode = z.object({
  source: z.enum(['chat_chunk', 'document', 'onboarding', 'correction', 'manual', 'review']),
  title: z.string().optional(),
  summary: z.string().optional(),
  source_uri: z.string().optional(),
});

const InputConcept = z.object({
  name: z.string().min(1),
  user_summary: z.string().optional(),
  type_hint: z.string().optional(),
  initial_mastery: z.number().min(0).max(1).default(0.1),
  initial_depth: DepthSchema.default('NONE'),
  merge_into_id: z.string().uuid().optional(),
  force_new: z.boolean().default(false),
});

const InputAnalogy = z.object({
  description: z.string().min(1),
  user_summary: z.string().optional(),
  from_concept: z.string(),
  to_concept: z.string(),
  strength: z.number().min(0).max(1).default(0.7),
});

const InputSignal = z.object({
  concept: z.string(),
  evidence: z.string(),
  delta: z.number().min(-1).max(1),
  depth_observed: DepthSchema.optional(),
});

const EdgeTypeSchema = z.enum(Object.values(EDGE_TYPES) as [EdgeType, ...EdgeType[]]);

const InputEdge = z.object({
  type: EdgeTypeSchema,
  from: z.object({ label: z.string(), name: z.string() }),
  to: z.object({ label: z.string(), name: z.string() }),
});

export const UpdateUserModelInput = z.object({
  episode: InputEpisode,
  concepts: z.array(InputConcept).default([]),
  analogies: z.array(InputAnalogy).default([]),
  signals: z.array(InputSignal).default([]),
  edges: z.array(InputEdge).default([]),
});
export type UpdateUserModelInput = z.infer<typeof UpdateUserModelInput>;

// ----------------------------------------------------------------------------
// Output shape
// ----------------------------------------------------------------------------

export type UpsertStatus =
  | { status: 'created'; id: string }
  | { status: 'merged'; id: string; matched_via: 'exact' | 'embedding'; score?: number }
  | {
      status: 'needs_disambiguation';
      candidates: Array<{ id: string; name: string; score: number }>;
    }
  | { status: 'skipped'; reason: string };

export interface ConceptResult {
  input_index: number;
  name: string;
  result: UpsertStatus;
  mastery?: number;
  depth?: Depth;
}

export interface AnalogyResult {
  input_index: number;
  description: string;
  result: UpsertStatus;
  edges_linked?: { from_concept_id?: string; to_concept_id?: string };
}

export interface SignalResult {
  input_index: number;
  concept: string;
  status: 'applied' | 'failed';
  concept_id?: string;
  new_mastery?: number;
  new_depth?: Depth;
  reason?: string;
}

export interface EdgeResult {
  input_index: number;
  status: 'merged' | 'failed';
  reason?: string;
}

export interface UpdateUserModelResult {
  episode_id: string;
  ts: string;
  concepts: ConceptResult[];
  analogies: AnalogyResult[];
  signals: SignalResult[];
  edges: EdgeResult[];
}

// ----------------------------------------------------------------------------
// Main entry
// ----------------------------------------------------------------------------

export async function updateUserModel(
  input: UpdateUserModelInput
): Promise<UpdateUserModelResult> {
  const driver = getDriver();
  const nowIso = new Date().toISOString();
  const episodeId = randomUUID();

  await createEpisode(driver, episodeId, nowIso, input.episode);

  const conceptResults: ConceptResult[] = [];
  const conceptNameToId = new Map<string, string>();

  for (let i = 0; i < input.concepts.length; i++) {
    const c = input.concepts[i];
    const r = await upsertConcept(driver, c, nowIso, episodeId);
    conceptResults.push({ input_index: i, name: c.name, ...r });
    const id = idFromResult(r.result);
    if (id) conceptNameToId.set(c.name, id);
  }

  const analogyResults: AnalogyResult[] = [];
  for (let i = 0; i < input.analogies.length; i++) {
    const a = input.analogies[i];
    const r = await upsertAnalogy(driver, a, nowIso, episodeId, conceptNameToId);
    analogyResults.push({ input_index: i, description: a.description, ...r });
  }

  const signalResults: SignalResult[] = [];
  for (let i = 0; i < input.signals.length; i++) {
    const s = input.signals[i];
    const r = await applySignal(driver, s, nowIso, episodeId, conceptNameToId);
    signalResults.push({ ...r, input_index: i, concept: s.concept });
  }

  const edgeResults: EdgeResult[] = [];
  for (let i = 0; i < input.edges.length; i++) {
    const e = input.edges[i];
    const r = await mergeGenericEdge(driver, e);
    edgeResults.push({ ...r, input_index: i });
  }

  return {
    episode_id: episodeId,
    ts: nowIso,
    concepts: conceptResults,
    analogies: analogyResults,
    signals: signalResults,
    edges: edgeResults,
  };
}

// ----------------------------------------------------------------------------
// Episode
// ----------------------------------------------------------------------------

async function createEpisode(
  driver: Driver,
  id: string,
  ts: string,
  ep: z.infer<typeof InputEpisode>
): Promise<void> {
  const session = driver.session();
  try {
    await session.run(
      `CREATE (e:${NODE_LABELS.Episode} {
         id: $id, ts: $ts, source: $source,
         title: $title, summary: $summary, source_uri: $source_uri,
         deleted_at: null
       })`,
      {
        id,
        ts,
        source: ep.source,
        title: ep.title ?? null,
        summary: ep.summary ?? null,
        source_uri: ep.source_uri ?? null,
      }
    );
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Concept upsert (with 3-tier dedup)
// ----------------------------------------------------------------------------

interface UpsertOutcome {
  result: UpsertStatus;
  mastery?: number;
  depth?: Depth;
}

async function upsertConcept(
  driver: Driver,
  c: z.infer<typeof InputConcept>,
  nowIso: string,
  episodeId: string
): Promise<UpsertOutcome> {
  let resolvedId: string;
  let matched: UpsertStatus['status'] = 'created';
  let matched_via: 'exact' | 'embedding' | undefined;
  let score: number | undefined;

  // Caller-driven disambiguation resolution (re-call path)
  if (c.merge_into_id) {
    resolvedId = c.merge_into_id;
    matched = 'merged';
    matched_via = 'exact';
  } else if (c.force_new) {
    resolvedId = randomUUID();
    matched = 'created';
  } else {
    const embedding = await embed(
      embeddingText(NODE_LABELS.Concept, { name: c.name, summary: c.user_summary })
    );
    const dedup = await dedupNode(driver, {
      label: NODE_LABELS.Concept,
      naturalKeyValue: c.name,
      embedding,
    });
    if (dedup.status === 'needs_disambiguation') {
      return { result: { status: 'needs_disambiguation', candidates: dedup.candidates } };
    }
    if (dedup.status === 'matched_exact') {
      resolvedId = dedup.id;
      matched = 'merged';
      matched_via = 'exact';
    } else if (dedup.status === 'matched_embedding') {
      resolvedId = dedup.id;
      matched = 'merged';
      matched_via = 'embedding';
      score = dedup.score;
    } else {
      resolvedId = randomUUID();
      matched = 'created';
    }
  }

  // Re-embed with full context, then upsert
  const embedding = await embed(
    embeddingText(NODE_LABELS.Concept, { name: c.name, summary: c.user_summary })
  );

  const session = driver.session();
  try {
    await session.run(
      `MERGE (n:${NODE_LABELS.Concept} {id: $id})
       ON CREATE SET
         n.name = $name,
         n.user_summary = $user_summary,
         n.type_hint = $type_hint,
         n.mastery = $initial_mastery,
         n.depth = $initial_depth,
         n.first_seen = $now,
         n.last_reinforced = $now,
         n.embedding = $embedding,
         n.deleted_at = null
       ON MATCH SET
         n.user_summary = coalesce($user_summary, n.user_summary),
         n.type_hint = coalesce($type_hint, n.type_hint),
         n.embedding = $embedding,
         n.deleted_at = null
       WITH n
       MATCH (ep:${NODE_LABELS.Episode} {id: $episode_id})
       MERGE (n)-[:${EDGE_TYPES.LearnedFrom}]->(ep)
       RETURN n.mastery AS mastery, n.depth AS depth`,
      {
        id: resolvedId,
        name: c.name,
        user_summary: c.user_summary ?? null,
        type_hint: c.type_hint ?? null,
        initial_mastery: c.initial_mastery,
        initial_depth: c.initial_depth,
        embedding,
        now: nowIso,
        episode_id: episodeId,
      }
    );
    const r = await session.run(
      `MATCH (n:${NODE_LABELS.Concept} {id: $id}) RETURN n.mastery AS mastery, n.depth AS depth`,
      { id: resolvedId }
    );
    const mastery = r.records[0]?.get('mastery') as number | undefined;
    const depth = r.records[0]?.get('depth') as Depth | undefined;

    const result: UpsertStatus =
      matched === 'created'
        ? { status: 'created', id: resolvedId }
        : { status: 'merged', id: resolvedId, matched_via: matched_via ?? 'exact', score };
    return { result, mastery, depth };
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Analogy upsert (embedding-only dedup, plus from/to concept edges)
// ----------------------------------------------------------------------------

async function upsertAnalogy(
  driver: Driver,
  a: z.infer<typeof InputAnalogy>,
  nowIso: string,
  episodeId: string,
  conceptNameToId: Map<string, string>
): Promise<{ result: UpsertStatus; edges_linked?: AnalogyResult['edges_linked'] }> {
  const embedding = await embed(
    embeddingText(NODE_LABELS.Analogy, { description: a.description, summary: a.user_summary })
  );
  const dedup = await dedupNode(driver, {
    label: NODE_LABELS.Analogy,
    embedding,
  });

  let resolvedId: string;
  let matched: UpsertStatus['status'] = 'created';
  let matched_via: 'exact' | 'embedding' | undefined;
  let score: number | undefined;

  if (dedup.status === 'needs_disambiguation') {
    return { result: { status: 'needs_disambiguation', candidates: dedup.candidates } };
  }
  if (dedup.status === 'matched_embedding') {
    resolvedId = dedup.id;
    matched = 'merged';
    matched_via = 'embedding';
    score = dedup.score;
  } else {
    resolvedId = randomUUID();
  }

  const fromId = await resolveConceptByName(driver, a.from_concept, conceptNameToId);
  const toId = await resolveConceptByName(driver, a.to_concept, conceptNameToId);

  const session = driver.session();
  try {
    await session.run(
      `MERGE (n:${NODE_LABELS.Analogy} {id: $id})
       ON CREATE SET
         n.description = $description,
         n.user_summary = $user_summary,
         n.strength = $strength,
         n.first_seen = $now,
         n.last_reinforced = $now,
         n.embedding = $embedding,
         n.deleted_at = null
       ON MATCH SET
         n.user_summary = coalesce($user_summary, n.user_summary),
         n.strength = $strength,
         n.embedding = $embedding,
         n.last_reinforced = $now,
         n.deleted_at = null
       WITH n
       MATCH (ep:${NODE_LABELS.Episode} {id: $episode_id})
       MERGE (n)-[:${EDGE_TYPES.LearnedFrom}]->(ep)`,
      {
        id: resolvedId,
        description: a.description,
        user_summary: a.user_summary ?? null,
        strength: a.strength,
        embedding,
        now: nowIso,
        episode_id: episodeId,
      }
    );

    if (fromId) {
      await session.run(
        `MATCH (c:${NODE_LABELS.Concept} {id: $cid}), (a:${NODE_LABELS.Analogy} {id: $aid})
         MERGE (c)-[:${EDGE_TYPES.UsesAnalogy}]->(a)`,
        { cid: fromId, aid: resolvedId }
      );
    }
    if (toId) {
      await session.run(
        `MATCH (a:${NODE_LABELS.Analogy} {id: $aid}), (c:${NODE_LABELS.Concept} {id: $cid})
         MERGE (a)-[:${EDGE_TYPES.ForConcept}]->(c)`,
        { aid: resolvedId, cid: toId }
      );
    }

    const result: UpsertStatus =
      matched === 'created'
        ? { status: 'created', id: resolvedId }
        : { status: 'merged', id: resolvedId, matched_via: matched_via ?? 'embedding', score };
    return {
      result,
      edges_linked: { from_concept_id: fromId ?? undefined, to_concept_id: toId ?? undefined },
    };
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Signal application (persist Signal node + update concept mastery/depth)
// ----------------------------------------------------------------------------

async function applySignal(
  driver: Driver,
  s: z.infer<typeof InputSignal>,
  nowIso: string,
  episodeId: string,
  conceptNameToId: Map<string, string>
): Promise<Omit<SignalResult, 'input_index' | 'concept'>> {
  const conceptId = await resolveConceptByName(driver, s.concept, conceptNameToId);
  if (!conceptId) {
    return { status: 'failed', reason: `concept '${s.concept}' not found in this payload or graph` };
  }

  const session = driver.session();
  try {
    const existing = await session.run(
      `MATCH (c:${NODE_LABELS.Concept} {id: $id})
       RETURN c.mastery AS mastery, c.last_reinforced AS last_reinforced, c.depth AS depth`,
      { id: conceptId }
    );
    const row = existing.records[0];
    if (!row) {
      return { status: 'failed', reason: `concept id ${conceptId} missing after lookup` };
    }
    const storedMastery = (row.get('mastery') as number) ?? 0;
    const lastReinforced = (row.get('last_reinforced') as string) ?? nowIso;
    const storedDepth = (row.get('depth') as Depth) ?? 'NONE';

    const { mastery, lastReinforcedIso } = applySignalDelta(
      storedMastery,
      lastReinforced,
      s.delta,
      Date.parse(nowIso)
    );
    const newDepth = s.depth_observed ? maxDepth(storedDepth, s.depth_observed) : storedDepth;

    const signalId = randomUUID();
    await session.run(
      `CREATE (sig:${NODE_LABELS.Signal} {
         id: $sid, ts: $ts, target_concept_id: $cid, evidence: $evidence,
         delta: $delta, depth_observed: $depth_observed, episode_id: $eid
       })
       WITH sig
       MATCH (c:${NODE_LABELS.Concept} {id: $cid}), (ep:${NODE_LABELS.Episode} {id: $eid})
       MERGE (sig)-[:LEARNED_FROM]->(ep)
       MERGE (sig)-[:ABOUT]->(c)
       SET c.mastery = $new_mastery,
           c.depth = $new_depth,
           c.last_reinforced = $new_last_reinforced`,
      {
        sid: signalId,
        ts: nowIso,
        cid: conceptId,
        evidence: s.evidence,
        delta: s.delta,
        depth_observed: s.depth_observed ?? null,
        eid: episodeId,
        new_mastery: mastery,
        new_depth: newDepth,
        new_last_reinforced: lastReinforcedIso,
      }
    );

    return {
      status: 'applied',
      concept_id: conceptId,
      new_mastery: mastery,
      new_depth: newDepth,
    };
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Generic edge merge (caller provides explicit endpoints by label+name)
// ----------------------------------------------------------------------------

async function mergeGenericEdge(
  driver: Driver,
  e: z.infer<typeof InputEdge>
): Promise<Omit<EdgeResult, 'input_index'>> {
  const session = driver.session();
  try {
    const fromRes = await session.run(
      `MATCH (n:${e.from.label}) WHERE n.name = $name AND n.deleted_at IS NULL RETURN n.id AS id LIMIT 1`,
      { name: e.from.name }
    );
    const toRes = await session.run(
      `MATCH (n:${e.to.label}) WHERE n.name = $name AND n.deleted_at IS NULL RETURN n.id AS id LIMIT 1`,
      { name: e.to.name }
    );
    const fromId = fromRes.records[0]?.get('id');
    const toId = toRes.records[0]?.get('id');
    if (!fromId || !toId) {
      return {
        status: 'failed',
        reason: `endpoint not found (from=${!!fromId}, to=${!!toId})`,
      };
    }
    await session.run(
      `MATCH (a:${e.from.label} {id: $fromId}), (b:${e.to.label} {id: $toId})
       MERGE (a)-[:${e.type}]->(b)`,
      { fromId, toId }
    );
    return { status: 'merged' };
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

async function resolveConceptByName(
  driver: Driver,
  name: string,
  cache: Map<string, string>
): Promise<string | null> {
  const cached = cache.get(name);
  if (cached) return cached;
  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (c:${NODE_LABELS.Concept})
       WHERE toLower(c.name) = toLower($name) AND c.deleted_at IS NULL
       RETURN c.id AS id LIMIT 1`,
      { name }
    );
    const id = (res.records[0]?.get('id') as string | undefined) ?? null;
    if (id) cache.set(name, id);
    return id;
  } finally {
    await session.close();
  }
}

function idFromResult(r: UpsertStatus): string | null {
  if (r.status === 'created' || r.status === 'merged') return r.id;
  return null;
}
