import type { Driver } from 'neo4j-driver';

export const NODE_LABELS = {
  Concept: 'ConceptKnown',
  Analogy: 'Analogy',
  Confusion: 'Confusion',
  Frame: 'MentalFrame',
  Vocabulary: 'Vocabulary',
  Preference: 'Preference',
  Episode: 'Episode',
  Signal: 'Signal',
} as const;
export type NodeLabel = (typeof NODE_LABELS)[keyof typeof NODE_LABELS];

export const EDGE_TYPES = {
  LinkedTo: 'LINKED_TO',
  UsesAnalogy: 'USES_ANALOGY',
  ForConcept: 'FOR_CONCEPT',
  ConfusedWith: 'CONFUSED_WITH',
  LearnedFrom: 'LEARNED_FROM',
  PrerequisiteOf: 'PREREQUISITE_OF',
  UsesFrame: 'USES_FRAME',
} as const;
export type EdgeType = (typeof EDGE_TYPES)[keyof typeof EDGE_TYPES];

export const DEPTH_ORDER = ['NONE', 'RECOGNIZE', 'EXPLAIN', 'TEACH'] as const;
export type Depth = (typeof DEPTH_ORDER)[number];

export const EMBEDDED_LABELS: readonly NodeLabel[] = [
  NODE_LABELS.Concept,
  NODE_LABELS.Analogy,
  NODE_LABELS.Confusion,
  NODE_LABELS.Frame,
];

/** Natural-key property per label (for exact-match dedup tier). Labels not listed dedup on embedding only. */
export const NATURAL_KEY: Partial<Record<NodeLabel, string>> = {
  [NODE_LABELS.Concept]: 'name',
  [NODE_LABELS.Frame]: 'name',
  [NODE_LABELS.Vocabulary]: 'term',
  [NODE_LABELS.Preference]: 'dimension',
};

export const EMBEDDING_DIM = Number.parseInt(
  process.env.OLLAMA_EMBED_DIMENSIONS ?? '768',
  10
);
export const MASTERY_HALF_LIFE_DAYS = Number.parseFloat(
  process.env.MASTERY_HALF_LIFE_DAYS ?? '30'
);
export const DEDUP_HIGH_THRESHOLD = Number.parseFloat(
  process.env.DEDUP_HIGH_THRESHOLD ?? '0.90'
);
export const DEDUP_LOW_THRESHOLD = Number.parseFloat(
  process.env.DEDUP_LOW_THRESHOLD ?? '0.80'
);

function vectorIndexName(label: NodeLabel): string {
  return `${label.toLowerCase()}_embedding_idx`;
}

export function vectorIndexFor(label: NodeLabel): string {
  return vectorIndexName(label);
}

export async function initSchema(driver: Driver): Promise<void> {
  const session = driver.session();
  try {
    // UUID uniqueness on every label
    for (const label of Object.values(NODE_LABELS)) {
      await session.run(
        `CREATE CONSTRAINT IF NOT EXISTS FOR (n:${label}) REQUIRE n.id IS UNIQUE`
      );
    }

    // Natural-key uniqueness where applicable
    for (const [label, prop] of Object.entries(NATURAL_KEY)) {
      await session.run(
        `CREATE CONSTRAINT IF NOT EXISTS FOR (n:${label}) REQUIRE n.${prop} IS UNIQUE`
      );
    }

    // Soft-delete index per label (queries filter on this constantly)
    for (const label of Object.values(NODE_LABELS)) {
      await session.run(
        `CREATE INDEX IF NOT EXISTS FOR (n:${label}) ON (n.deleted_at)`
      );
    }

    // Decay-staleness index on Concept
    await session.run(
      `CREATE INDEX IF NOT EXISTS FOR (n:${NODE_LABELS.Concept}) ON (n.last_reinforced)`
    );

    // Vector indexes for embedded labels
    for (const label of EMBEDDED_LABELS) {
      await session.run(
        `CREATE VECTOR INDEX ${vectorIndexName(label)} IF NOT EXISTS
         FOR (n:${label}) ON (n.embedding)
         OPTIONS { indexConfig: {
           \`vector.dimensions\`: ${EMBEDDING_DIM},
           \`vector.similarity_function\`: 'cosine'
         }}`
      );
    }
  } finally {
    await session.close();
  }
}
