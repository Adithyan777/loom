import { z } from 'zod';
import neo4j, { type Driver } from 'neo4j-driver';
import { getDriver } from './neo4j.js';
import { embed } from './embed.js';
import {
  EMBEDDED_LABELS,
  EDGE_TYPES,
  NODE_LABELS,
  vectorIndexFor,
  type EdgeType,
  type NodeLabel,
  type Depth,
} from './schema.js';
import { decayedMastery } from './mastery.js';

// ----------------------------------------------------------------------------
// search_by_topic — vector search across embedded labels
// ----------------------------------------------------------------------------

export const SearchByTopicInput = z.object({
  query: z.string().min(1),
  labels: z.array(z.string()).optional(),
  top_k: z.number().int().min(1).max(50).default(5),
});
export type SearchByTopicInput = z.infer<typeof SearchByTopicInput>;

export interface SearchHit {
  id: string;
  label: NodeLabel;
  name: string;
  score: number;
  mastery?: number;
  depth?: Depth;
}

export async function searchByTopic(input: SearchByTopicInput): Promise<SearchHit[]> {
  const driver = getDriver();
  const queryEmbedding = await embed(input.query);
  const scopedLabels: NodeLabel[] = (
    input.labels && input.labels.length > 0
      ? (input.labels.filter((l) => EMBEDDED_LABELS.includes(l as NodeLabel)) as NodeLabel[])
      : [...EMBEDDED_LABELS]
  );

  const results: SearchHit[] = [];
  for (const label of scopedLabels) {
    const hits = await searchLabel(driver, label, queryEmbedding, input.top_k);
    results.push(...hits);
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, input.top_k);
}

async function searchLabel(
  driver: Driver,
  label: NodeLabel,
  embedding: number[],
  topK: number
): Promise<SearchHit[]> {
  const session = driver.session();
  try {
    const res = await session.run(
      `CALL db.index.vector.queryNodes($indexName, $topK, $embedding)
       YIELD node, score
       WITH node, score WHERE node.deleted_at IS NULL
       RETURN node.id AS id,
              coalesce(node.name, node.description, node.term, 'unnamed') AS name,
              score,
              node.mastery AS mastery,
              node.depth AS depth,
              node.last_reinforced AS last_reinforced`,
      { indexName: vectorIndexFor(label), topK, embedding }
    );
    return res.records.map((r) => {
      const storedMastery = r.get('mastery') as number | null;
      const lastReinforced = r.get('last_reinforced') as string | null;
      const hit: SearchHit = {
        id: r.get('id') as string,
        label,
        name: r.get('name') as string,
        score: r.get('score') as number,
      };
      if (storedMastery !== null && lastReinforced) {
        hit.mastery = decayedMastery(storedMastery, lastReinforced);
        hit.depth = (r.get('depth') as Depth) ?? 'NONE';
      }
      return hit;
    });
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// get_node — full node payload + summary of incident edges
// ----------------------------------------------------------------------------

export const GetNodeInput = z.object({
  id: z.string().uuid(),
});
export type GetNodeInput = z.infer<typeof GetNodeInput>;

export interface NodeEdgeSummary {
  type: EdgeType;
  direction: 'in' | 'out';
  other: { id: string; label: string; name: string };
}

export type GetNodeResult =
  | {
      found: true;
      id: string;
      labels: string[];
      properties: Record<string, unknown>;
      edges: NodeEdgeSummary[];
    }
  | { found: false };

export async function getNode(input: GetNodeInput): Promise<GetNodeResult> {
  const driver = getDriver();
  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (n {id: $id})
       OPTIONAL MATCH (n)-[r_out]->(m_out)
       OPTIONAL MATCH (m_in)-[r_in]->(n)
       RETURN n, labels(n) AS labels,
              collect(DISTINCT {dir:'out', type:type(r_out), other_id:m_out.id, other_label:labels(m_out)[0], other_name:coalesce(m_out.name,m_out.description,m_out.term,'unnamed')}) AS out_edges,
              collect(DISTINCT {dir:'in',  type:type(r_in),  other_id:m_in.id,  other_label:labels(m_in)[0],  other_name:coalesce(m_in.name,m_in.description,m_in.term,'unnamed')})  AS in_edges`,
      { id: input.id }
    );
    const rec = res.records[0];
    if (!rec) return { found: false };

    const node = rec.get('n');
    const labels = rec.get('labels') as string[];
    const props = withDecayedMastery(node.properties as Record<string, unknown>);
    const edges: NodeEdgeSummary[] = [];
    for (const e of [
      ...(rec.get('out_edges') as Array<Record<string, unknown>>),
      ...(rec.get('in_edges') as Array<Record<string, unknown>>),
    ]) {
      if (!e.type || !e.other_id) continue;
      edges.push({
        type: e.type as EdgeType,
        direction: e.dir as 'in' | 'out',
        other: {
          id: e.other_id as string,
          label: (e.other_label as string) ?? 'unknown',
          name: (e.other_name as string) ?? 'unnamed',
        },
      });
    }

    return { found: true, id: input.id, labels, properties: props, edges };
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// get_neighbors — bounded traversal returning nodes + edges
// ----------------------------------------------------------------------------

export const GetNeighborsInput = z.object({
  id: z.string().uuid(),
  edge_types: z
    .array(z.enum(Object.values(EDGE_TYPES) as [EdgeType, ...EdgeType[]]))
    .optional(),
  depth: z.number().int().min(1).max(4).default(2),
  direction: z.enum(['in', 'out', 'both']).default('both'),
});
export type GetNeighborsInput = z.infer<typeof GetNeighborsInput>;

export interface NeighborNode {
  id: string;
  labels: string[];
  name: string;
  properties: Record<string, unknown>;
  hops_from_center: number;
}

export interface NeighborEdge {
  from_id: string;
  to_id: string;
  type: EdgeType;
}

export interface GetNeighborsResult {
  center_id: string;
  nodes: NeighborNode[];
  edges: NeighborEdge[];
}

export async function getNeighbors(input: GetNeighborsInput): Promise<GetNeighborsResult> {
  const driver = getDriver();
  const arrow =
    input.direction === 'out' ? '-[r*1..%d%s]->' : input.direction === 'in' ? '<-[r*1..%d%s]-' : '-[r*1..%d%s]-';
  const edgeFilter =
    input.edge_types && input.edge_types.length > 0
      ? `:${input.edge_types.join('|')}`
      : '';
  const pattern = arrow.replace('%d', String(input.depth)).replace('%s', edgeFilter);

  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (center {id: $id})
       OPTIONAL MATCH p = (center)${pattern}(other)
       WITH center, p, other
       WHERE other IS NULL OR other.deleted_at IS NULL
       WITH center,
            collect(DISTINCT other) AS others,
            collect(DISTINCT p) AS paths
       RETURN center, others, paths`,
      { id: input.id }
    );
    const rec = res.records[0];
    if (!rec) return { center_id: input.id, nodes: [], edges: [] };

    const center = rec.get('center');
    const others = (rec.get('others') as unknown[]).filter((n) => n !== null);
    const paths = (rec.get('paths') as unknown[]).filter((p) => p !== null);

    const nodeMap = new Map<string, NeighborNode>();
    addNode(nodeMap, center, 0);
    for (const o of others) {
      const hops = shortestHopsFor(paths, (o as { identity: unknown }).identity);
      addNode(nodeMap, o, hops);
    }

    const edges: NeighborEdge[] = [];
    const seen = new Set<string>();
    for (const p of paths) {
      const segments = (p as { segments?: Array<Record<string, unknown>> }).segments ?? [];
      for (const seg of segments) {
        const rel = seg.relationship as
          | { type: string; start: unknown; end: unknown; startNodeElementId?: string; endNodeElementId?: string }
          | undefined;
        const start = seg.start as { properties?: Record<string, unknown> } | undefined;
        const end = seg.end as { properties?: Record<string, unknown> } | undefined;
        if (!rel || !start?.properties?.id || !end?.properties?.id) continue;
        const key = `${start.properties.id}|${rel.type}|${end.properties.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          from_id: start.properties.id as string,
          to_id: end.properties.id as string,
          type: rel.type as EdgeType,
        });
      }
    }

    return { center_id: input.id, nodes: [...nodeMap.values()], edges };
  } finally {
    await session.close();
  }
}

function addNode(map: Map<string, NeighborNode>, raw: unknown, hops: number): void {
  const node = raw as
    | { labels?: string[]; properties?: Record<string, unknown> }
    | null;
  if (!node?.properties?.id) return;
  const id = node.properties.id as string;
  const existing = map.get(id);
  if (existing && existing.hops_from_center <= hops) return;
  const props = withDecayedMastery(node.properties);
  map.set(id, {
    id,
    labels: node.labels ?? [],
    name: (props.name ?? props.description ?? props.term ?? 'unnamed') as string,
    properties: props,
    hops_from_center: hops,
  });
}

function shortestHopsFor(paths: unknown[], identity: unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (const p of paths) {
    const segments = (p as { segments?: unknown[]; end?: { identity?: unknown } }).segments;
    const end = (p as { end?: { identity?: unknown } }).end;
    if (!segments || !end) continue;
    if (String(end.identity) === String(identity)) {
      best = Math.min(best, segments.length);
    }
  }
  return Number.isFinite(best) ? best : 1;
}

// ----------------------------------------------------------------------------
// get_signals — audit trail for a concept
// ----------------------------------------------------------------------------

export const GetSignalsInput = z.object({
  concept_id: z.string().uuid(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type GetSignalsInput = z.infer<typeof GetSignalsInput>;

export interface SignalRecord {
  id: string;
  ts: string;
  evidence: string;
  delta: number;
  depth_observed: Depth | null;
  episode_id: string;
}

export async function getSignals(input: GetSignalsInput): Promise<SignalRecord[]> {
  const driver = getDriver();
  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (sig:${NODE_LABELS.Signal})-[:ABOUT]->(c:${NODE_LABELS.Concept} {id: $cid})
       RETURN sig.id AS id, sig.ts AS ts, sig.evidence AS evidence,
              sig.delta AS delta, sig.depth_observed AS depth, sig.episode_id AS episode_id
       ORDER BY sig.ts DESC
       LIMIT $limit`,
      { cid: input.concept_id, limit: neo4j.int(input.limit) }
    );
    return res.records.map((r) => ({
      id: r.get('id') as string,
      ts: r.get('ts') as string,
      evidence: r.get('evidence') as string,
      delta: r.get('delta') as number,
      depth_observed: (r.get('depth') as Depth | null) ?? null,
      episode_id: r.get('episode_id') as string,
    }));
  } finally {
    await session.close();
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function withDecayedMastery(props: Record<string, unknown>): Record<string, unknown> {
  const { embedding: _embedding, ...rest } = props;
  const stored = rest.mastery;
  const last = rest.last_reinforced;
  if (typeof stored === 'number' && typeof last === 'string') {
    return { ...rest, mastery: decayedMastery(stored, last), mastery_stored: stored };
  }
  return rest;
}
