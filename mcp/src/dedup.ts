import type { Driver } from 'neo4j-driver';
import {
  DEDUP_HIGH_THRESHOLD,
  DEDUP_LOW_THRESHOLD,
  NATURAL_KEY,
  vectorIndexFor,
  type NodeLabel,
} from './schema.js';

export type DedupCandidate = { id: string; name: string; score: number };

export type DedupResult =
  | { status: 'matched_exact'; id: string }
  | { status: 'matched_embedding'; id: string; score: number }
  | { status: 'needs_disambiguation'; candidates: DedupCandidate[] }
  | { status: 'new' };

export async function resolveByNaturalKey(
  driver: Driver,
  label: NodeLabel,
  value: string
): Promise<string | null> {
  const prop = NATURAL_KEY[label];
  if (!prop) return null;
  const session = driver.session();
  try {
    const res = await session.run(
      `MATCH (n:${label})
       WHERE toLower(n.${prop}) = toLower($value) AND n.deleted_at IS NULL
       RETURN n.id AS id LIMIT 1`,
      { value }
    );
    return res.records[0]?.get('id') ?? null;
  } finally {
    await session.close();
  }
}

export async function resolveByEmbedding(
  driver: Driver,
  label: NodeLabel,
  embedding: number[],
  topK = 5
): Promise<DedupCandidate[]> {
  const session = driver.session();
  try {
    const res = await session.run(
      `CALL db.index.vector.queryNodes($indexName, $topK, $embedding)
       YIELD node, score
       WITH node, score WHERE node.deleted_at IS NULL
       RETURN node.id AS id,
              coalesce(node.name, node.description, node.term, 'unnamed') AS name,
              score
       ORDER BY score DESC`,
      {
        indexName: vectorIndexFor(label),
        topK,
        embedding,
      }
    );
    return res.records.map((r) => ({
      id: r.get('id') as string,
      name: r.get('name') as string,
      score: r.get('score') as number,
    }));
  } finally {
    await session.close();
  }
}

export interface DedupInput {
  label: NodeLabel;
  naturalKeyValue?: string;
  embedding: number[];
}

export async function dedupNode(driver: Driver, input: DedupInput): Promise<DedupResult> {
  // Tier 1: exact natural-key match (if label has one and value provided)
  if (input.naturalKeyValue && NATURAL_KEY[input.label]) {
    const exactId = await resolveByNaturalKey(driver, input.label, input.naturalKeyValue);
    if (exactId) return { status: 'matched_exact', id: exactId };
  }
  // Tier 2/3: embedding similarity
  const candidates = await resolveByEmbedding(driver, input.label, input.embedding, 5);
  if (candidates.length === 0) return { status: 'new' };
  const top = candidates[0];
  if (top.score >= DEDUP_HIGH_THRESHOLD) {
    return { status: 'matched_embedding', id: top.id, score: top.score };
  }
  const fuzzy = candidates.filter((c) => c.score >= DEDUP_LOW_THRESHOLD);
  if (fuzzy.length > 0) {
    return { status: 'needs_disambiguation', candidates: fuzzy };
  }
  return { status: 'new' };
}
