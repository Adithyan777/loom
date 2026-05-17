import { z } from 'zod';
import { getDriver } from './neo4j.js';
import { embed } from './embed.js';
import {
  NODE_LABELS,
  EDGE_TYPES,
  vectorIndexFor,
  type Depth,
} from './schema.js';
import { decayedMastery } from './mastery.js';

// ----------------------------------------------------------------------------
// query_user_model — assembled user-context block for the explainer
// ----------------------------------------------------------------------------

export const QueryUserModelInput = z.object({
  topic: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  hops: z.number().int().min(1).max(3).default(2),
  top_k: z.number().int().min(1).max(20).default(8),
});
export type QueryUserModelInput = z.infer<typeof QueryUserModelInput>;

export interface ConceptHit {
  id: string;
  name: string;
  user_summary: string | null;
  type_hint: string | null;
  mastery: number;
  mastery_stored: number;
  depth: Depth;
  matched_query?: string;
  score?: number;
  hops_from_match?: number;
}

export interface AnalogyHit {
  id: string;
  description: string;
  user_summary: string | null;
  strength: number;
  score: number;
  endpoints: { from_concept?: { id: string; name: string }; to_concept?: { id: string; name: string } };
}

export interface ConfusionHit {
  id: string;
  what_went_wrong: string;
  resolution: string | null;
  status: string;
  score: number;
}

export interface FrameHit {
  id: string;
  name: string;
  description: string;
  score: number;
}

export interface QueryUserModelResult {
  queries: string[];
  matched_concepts: ConceptHit[];
  related_concepts: ConceptHit[];
  related_edges: Array<{ from_id: string; to_id: string; type: string }>;
  analogies_user_uses: AnalogyHit[];
  prior_confusions: ConfusionHit[];
  frames: FrameHit[];
  preferences: Record<string, { value: string; confidence: number }>;
  summary: string;
}

export async function queryUserModel(
  input: QueryUserModelInput
): Promise<QueryUserModelResult> {
  const driver = getDriver();
  const queries = Array.isArray(input.topic) ? input.topic : [input.topic];

  // Vector-search each label per query
  const matchedConcepts = new Map<string, ConceptHit>();
  const analogyMap = new Map<string, AnalogyHit>();
  const confusionMap = new Map<string, ConfusionHit>();
  const frameMap = new Map<string, FrameHit>();

  for (const q of queries) {
    const emb = await embed(q);
    await Promise.all([
      collectConcepts(driver, q, emb, input.top_k, matchedConcepts),
      collectAnalogies(driver, emb, input.top_k, analogyMap),
      collectConfusions(driver, emb, input.top_k, confusionMap),
      collectFrames(driver, emb, input.top_k, frameMap),
    ]);
  }

  // Expand to related concepts via graph traversal
  const matchedIds = [...matchedConcepts.keys()];
  const relatedConcepts = new Map<string, ConceptHit>();
  const relatedEdges: Array<{ from_id: string; to_id: string; type: string }> = [];
  if (matchedIds.length > 0) {
    await collectRelated(driver, matchedIds, input.hops, relatedConcepts, relatedEdges, matchedConcepts);
  }

  const preferences = await loadPreferences(driver);

  const result: QueryUserModelResult = {
    queries,
    matched_concepts: [...matchedConcepts.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
    related_concepts: [...relatedConcepts.values()].sort(
      (a, b) => (a.hops_from_match ?? 9) - (b.hops_from_match ?? 9) || b.mastery - a.mastery
    ),
    related_edges: relatedEdges,
    analogies_user_uses: [...analogyMap.values()].sort((a, b) => b.score - a.score),
    prior_confusions: [...confusionMap.values()].sort((a, b) => b.score - a.score),
    frames: [...frameMap.values()].sort((a, b) => b.score - a.score),
    preferences,
    summary: '',
  };
  result.summary = buildSummary(result);
  return result;
}

// ----- collectors ---------------------------------------------------------

async function collectConcepts(
  driver: ReturnType<typeof getDriver>,
  query: string,
  embedding: number[],
  topK: number,
  out: Map<string, ConceptHit>
): Promise<void> {
  const session = driver.session();
  try {
    const res = await session.run(
      `CALL db.index.vector.queryNodes($idx, $topK, $embedding)
       YIELD node, score
       WITH node, score WHERE node.deleted_at IS NULL
       RETURN node.id AS id, node.name AS name, node.user_summary AS user_summary,
              node.type_hint AS type_hint, node.mastery AS mastery,
              node.depth AS depth, node.last_reinforced AS last_reinforced, score`,
      { idx: vectorIndexFor(NODE_LABELS.Concept), topK, embedding }
    );
    for (const r of res.records) {
      const id = r.get('id') as string;
      const stored = (r.get('mastery') as number) ?? 0;
      const last = (r.get('last_reinforced') as string) ?? new Date().toISOString();
      const score = r.get('score') as number;
      const existing = out.get(id);
      if (existing && existing.score && existing.score >= score) continue;
      out.set(id, {
        id,
        name: r.get('name') as string,
        user_summary: (r.get('user_summary') as string | null) ?? null,
        type_hint: (r.get('type_hint') as string | null) ?? null,
        mastery: decayedMastery(stored, last),
        mastery_stored: stored,
        depth: (r.get('depth') as Depth) ?? 'NONE',
        matched_query: query,
        score,
      });
    }
  } finally {
    await session.close();
  }
}

async function collectAnalogies(
  driver: ReturnType<typeof getDriver>,
  embedding: number[],
  topK: number,
  out: Map<string, AnalogyHit>
): Promise<void> {
  const session = driver.session();
  try {
    const res = await session.run(
      `CALL db.index.vector.queryNodes($idx, $topK, $embedding)
       YIELD node, score
       WITH node, score WHERE node.deleted_at IS NULL
       OPTIONAL MATCH (from:${NODE_LABELS.Concept})-[:${EDGE_TYPES.UsesAnalogy}]->(node)
       OPTIONAL MATCH (node)-[:${EDGE_TYPES.ForConcept}]->(to:${NODE_LABELS.Concept})
       RETURN node.id AS id, node.description AS description, node.user_summary AS user_summary,
              node.strength AS strength, score,
              from.id AS from_id, from.name AS from_name,
              to.id AS to_id, to.name AS to_name`,
      { idx: vectorIndexFor(NODE_LABELS.Analogy), topK, embedding }
    );
    for (const r of res.records) {
      const id = r.get('id') as string;
      const score = r.get('score') as number;
      const existing = out.get(id);
      if (existing && existing.score >= score) continue;
      const fromId = r.get('from_id') as string | null;
      const toId = r.get('to_id') as string | null;
      out.set(id, {
        id,
        description: r.get('description') as string,
        user_summary: (r.get('user_summary') as string | null) ?? null,
        strength: (r.get('strength') as number) ?? 0,
        score,
        endpoints: {
          from_concept: fromId ? { id: fromId, name: r.get('from_name') as string } : undefined,
          to_concept: toId ? { id: toId, name: r.get('to_name') as string } : undefined,
        },
      });
    }
  } finally {
    await session.close();
  }
}

async function collectConfusions(
  driver: ReturnType<typeof getDriver>,
  embedding: number[],
  topK: number,
  out: Map<string, ConfusionHit>
): Promise<void> {
  const session = driver.session();
  try {
    const res = await session.run(
      `CALL db.index.vector.queryNodes($idx, $topK, $embedding)
       YIELD node, score
       WITH node, score WHERE node.deleted_at IS NULL
       RETURN node.id AS id, node.what_went_wrong AS what_went_wrong,
              node.resolution AS resolution, node.status AS status, score`,
      { idx: vectorIndexFor(NODE_LABELS.Confusion), topK, embedding }
    );
    for (const r of res.records) {
      const id = r.get('id') as string;
      const score = r.get('score') as number;
      const existing = out.get(id);
      if (existing && existing.score >= score) continue;
      out.set(id, {
        id,
        what_went_wrong: r.get('what_went_wrong') as string,
        resolution: (r.get('resolution') as string | null) ?? null,
        status: (r.get('status') as string) ?? 'open',
        score,
      });
    }
  } finally {
    await session.close();
  }
}

async function collectFrames(
  driver: ReturnType<typeof getDriver>,
  embedding: number[],
  topK: number,
  out: Map<string, FrameHit>
): Promise<void> {
  const session = driver.session();
  try {
    const res = await session.run(
      `CALL db.index.vector.queryNodes($idx, $topK, $embedding)
       YIELD node, score
       WITH node, score WHERE node.deleted_at IS NULL
       RETURN node.id AS id, node.name AS name, node.description AS description, score`,
      { idx: vectorIndexFor(NODE_LABELS.Frame), topK, embedding }
    );
    for (const r of res.records) {
      const id = r.get('id') as string;
      const score = r.get('score') as number;
      const existing = out.get(id);
      if (existing && existing.score >= score) continue;
      out.set(id, {
        id,
        name: r.get('name') as string,
        description: r.get('description') as string,
        score,
      });
    }
  } finally {
    await session.close();
  }
}

async function collectRelated(
  driver: ReturnType<typeof getDriver>,
  matchedIds: string[],
  hops: number,
  outNodes: Map<string, ConceptHit>,
  outEdges: Array<{ from_id: string; to_id: string; type: string }>,
  excludeIds: Map<string, ConceptHit>
): Promise<void> {
  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (seed:${NODE_LABELS.Concept}) WHERE seed.id IN $ids
       MATCH p = (seed)-[r*1..${hops}]-(other:${NODE_LABELS.Concept})
       WHERE other.deleted_at IS NULL AND NOT other.id IN $ids
       WITH other, min(length(p)) AS min_hops, collect(DISTINCT p) AS paths
       RETURN other.id AS id, other.name AS name, other.user_summary AS user_summary,
              other.type_hint AS type_hint, other.mastery AS mastery,
              other.depth AS depth, other.last_reinforced AS last_reinforced,
              min_hops, paths`,
      { ids: matchedIds }
    );
    for (const r of res.records) {
      const id = r.get('id') as string;
      if (excludeIds.has(id)) continue;
      const stored = (r.get('mastery') as number) ?? 0;
      const last = (r.get('last_reinforced') as string) ?? new Date().toISOString();
      outNodes.set(id, {
        id,
        name: r.get('name') as string,
        user_summary: (r.get('user_summary') as string | null) ?? null,
        type_hint: (r.get('type_hint') as string | null) ?? null,
        mastery: decayedMastery(stored, last),
        mastery_stored: stored,
        depth: (r.get('depth') as Depth) ?? 'NONE',
        hops_from_match: (r.get('min_hops') as { toNumber?: () => number })?.toNumber?.() ?? 1,
      });

      const paths = r.get('paths') as Array<{ segments?: Array<Record<string, unknown>> }>;
      const seen = new Set<string>();
      for (const p of paths) {
        const segments = p.segments ?? [];
        for (const seg of segments) {
          const rel = seg.relationship as { type?: string } | undefined;
          const start = seg.start as { properties?: { id?: string } } | undefined;
          const end = seg.end as { properties?: { id?: string } } | undefined;
          if (!rel?.type || !start?.properties?.id || !end?.properties?.id) continue;
          const key = `${start.properties.id}|${rel.type}|${end.properties.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          outEdges.push({
            from_id: start.properties.id,
            to_id: end.properties.id,
            type: rel.type,
          });
        }
      }
    }
  } finally {
    await session.close();
  }
}

async function loadPreferences(
  driver: ReturnType<typeof getDriver>
): Promise<Record<string, { value: string; confidence: number }>> {
  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (p:${NODE_LABELS.Preference}) WHERE p.deleted_at IS NULL
       RETURN p.dimension AS dimension, p.value AS value, p.confidence AS confidence`
    );
    const out: Record<string, { value: string; confidence: number }> = {};
    for (const r of res.records) {
      out[r.get('dimension') as string] = {
        value: r.get('value') as string,
        confidence: (r.get('confidence') as number) ?? 0.5,
      };
    }
    return out;
  } finally {
    await session.close();
  }
}

function buildSummary(r: QueryUserModelResult): string {
  const parts: string[] = [];
  if (r.matched_concepts.length === 0) {
    parts.push(`No matched concepts for ${r.queries.join(', ')} — graph is empty around this topic.`);
  } else {
    const known = r.matched_concepts.filter((c) => c.mastery >= 0.5);
    const weak = r.matched_concepts.filter((c) => c.mastery < 0.5 && c.depth !== 'NONE');
    const cold = r.matched_concepts.filter((c) => c.depth === 'NONE');
    if (known.length) parts.push(`Known: ${known.map((c) => `${c.name}(${c.depth.toLowerCase()},${c.mastery.toFixed(2)})`).join(', ')}.`);
    if (weak.length) parts.push(`Weak: ${weak.map((c) => `${c.name}(${c.mastery.toFixed(2)})`).join(', ')}.`);
    if (cold.length) parts.push(`New: ${cold.map((c) => c.name).join(', ')}.`);
  }
  if (r.analogies_user_uses.length) {
    parts.push(`${r.analogies_user_uses.length} analogies on file for related concepts.`);
  }
  if (r.prior_confusions.length) {
    parts.push(`${r.prior_confusions.length} prior confusions in this area — avoid repeating.`);
  }
  if (Object.keys(r.preferences).length) {
    const prefStr = Object.entries(r.preferences)
      .map(([k, v]) => `${k}=${v.value}`)
      .join(', ');
    parts.push(`Preferences: ${prefStr}.`);
  }
  return parts.join(' ');
}

// ----------------------------------------------------------------------------
// get_user_summary — high-level "who is this learner" snapshot
// ----------------------------------------------------------------------------

export const GetUserSummaryInput = z.object({});
export type GetUserSummaryInput = z.infer<typeof GetUserSummaryInput>;

export interface GetUserSummaryResult {
  concept_count: number;
  by_depth: Record<Depth, number>;
  by_label: Record<string, number>;
  top_mastery: Array<{ id: string; name: string; mastery: number; mastery_stored: number; depth: Depth }>;
  recent_concepts: Array<{
    id: string;
    name: string;
    mastery: number;
    mastery_stored: number;
    depth: Depth;
    last_reinforced: string;
  }>;
  recent_episodes: Array<{ id: string; ts: string; source: string; title: string | null }>;
  preferences: Record<string, { value: string; confidence: number }>;
}

export async function getUserSummary(): Promise<GetUserSummaryResult> {
  const driver = getDriver();
  const session = driver.session();
  try {
    const labelCounts = await session.run(
      `MATCH (n) WHERE n.deleted_at IS NULL
       WITH labels(n)[0] AS label, count(*) AS c
       RETURN label, c`
    );
    const by_label: Record<string, number> = {};
    for (const r of labelCounts.records) {
      by_label[r.get('label') as string] = toNum(r.get('c'));
    }

    const depthCounts = await session.run(
      `MATCH (c:${NODE_LABELS.Concept}) WHERE c.deleted_at IS NULL
       RETURN coalesce(c.depth, 'NONE') AS depth, count(*) AS c`
    );
    const by_depth: Record<Depth, number> = { NONE: 0, RECOGNIZE: 0, EXPLAIN: 0, TEACH: 0 };
    for (const r of depthCounts.records) {
      by_depth[r.get('depth') as Depth] = toNum(r.get('c'));
    }

    const concepts = await session.run(
      `MATCH (c:${NODE_LABELS.Concept}) WHERE c.deleted_at IS NULL
       RETURN c.id AS id, c.name AS name, c.mastery AS mastery,
              c.depth AS depth, c.last_reinforced AS last_reinforced`
    );
    const conceptList = concepts.records.map((r) => {
      const stored = (r.get('mastery') as number) ?? 0;
      const last = (r.get('last_reinforced') as string) ?? new Date().toISOString();
      return {
        id: r.get('id') as string,
        name: r.get('name') as string,
        mastery: decayedMastery(stored, last),
        mastery_stored: stored,
        depth: (r.get('depth') as Depth) ?? 'NONE',
        last_reinforced: last,
      };
    });
    const top_mastery = [...conceptList].sort((a, b) => b.mastery - a.mastery).slice(0, 5);
    const recent_concepts = [...conceptList]
      .sort((a, b) => Date.parse(b.last_reinforced) - Date.parse(a.last_reinforced))
      .slice(0, 5);

    const eps = await session.run(
      `MATCH (e:${NODE_LABELS.Episode}) WHERE e.deleted_at IS NULL
       RETURN e.id AS id, e.ts AS ts, e.source AS source, e.title AS title
       ORDER BY e.ts DESC LIMIT 5`
    );
    const recent_episodes = eps.records.map((r) => ({
      id: r.get('id') as string,
      ts: r.get('ts') as string,
      source: r.get('source') as string,
      title: (r.get('title') as string | null) ?? null,
    }));

    const preferences = await loadPreferences(driver);

    return {
      concept_count: by_label[NODE_LABELS.Concept] ?? 0,
      by_depth,
      by_label,
      top_mastery,
      recent_concepts,
      recent_episodes,
      preferences,
    };
  } finally {
    await session.close();
  }
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return v;
  if (v && typeof (v as { toNumber?: () => number }).toNumber === 'function') {
    return (v as { toNumber: () => number }).toNumber();
  }
  return 0;
}

