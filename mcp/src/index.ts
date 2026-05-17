import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { runPing } from './ping.js';
import { closeDriver, getDriver } from './neo4j.js';
import { initSchema } from './schema.js';
import { updateUserModel, UpdateUserModelInput } from './update.js';
import { correctUserModel, CorrectUserModelInput } from './correct.js';
import {
  queryUserModel,
  QueryUserModelInput,
  getUserSummary,
  GetUserSummaryInput,
} from './read.js';
import {
  searchByTopic,
  SearchByTopicInput,
  getNode,
  GetNodeInput,
  getNeighbors,
  GetNeighborsInput,
  getSignals,
  GetSignalsInput,
} from './primitives.js';
import { auditGraph, AuditGraphInput } from './audit.js';

const server = new McpServer({
  name: 'loom',
  version: '0.1.0',
});

// ---------- diagnostics ----------

server.registerTool(
  'ping',
  {
    title: 'Loom ping',
    description:
      'Verify Neo4j connection and Ollama embedding work end-to-end. Returns structured per-upstream status. Diagnostic tool — never throws; failures surface as ok:false in the payload.',
    inputSchema: {},
  },
  async () => {
    const result = await runPing();
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

// ---------- write path ----------

server.registerTool(
  'update_user_model',
  {
    title: 'Loom: update user model',
    description: [
      'Atomic ingest of what was learned about the user during this session.',
      'Pass concepts the user knows, analogies they use, signals (evidence of mastery changes), and edges.',
      '',
      'Dedup is three-tier: exact (name,type) match → embedding cosine ≥ 0.90 merges automatically → 0.80–0.90 returns {status:"needs_disambiguation", candidates:[...]} for that item. To resolve, re-call with the same concept and either merge_into_id (existing) or force_new (skip dedup).',
      '',
      'Mastery model: 0–1 with lazy exponential decay (30d half-life). Depth is monotonic NONE→RECOGNIZE→EXPLAIN→TEACH; only promoted, never demoted by signals.',
      '',
      'All upserts are linked to the supplied Episode via LEARNED_FROM for provenance.',
    ].join('\n'),
    inputSchema: UpdateUserModelInput.shape,
  },
  async (args) => {
    const result = await updateUserModel(args as UpdateUserModelInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.registerTool(
  'correct_user_model',
  {
    title: 'Loom: correct user model',
    description: [
      'User-driven correction of the model. Actions:',
      '- reset_mastery: zero mastery and depth on a concept',
      '- set_mastery: explicit mastery (0–1), optional depth override',
      '- set_property: edit a non-reserved property (e.g. user_summary, user_terms)',
      '- soft_delete: mark a node deleted (graph keeps it for audit; queries hide it)',
      '- set_preference: upsert a Preference by dimension (e.g. {dimension:"explanation_style", value:"code-first"})',
      '',
      'reason is required for every correction. Soft-delete is the only delete mode — hard deletes are intentionally not exposed.',
    ].join('\n'),
    inputSchema: { input: CorrectUserModelInput },
  },
  async (args) => {
    const result = await correctUserModel((args as { input: CorrectUserModelInput }).input);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

// ---------- read: convenience tools ----------

server.registerTool(
  'query_user_model',
  {
    title: 'Loom: query user model',
    description: [
      'Assembled user-context block for a topic (or array of topics). Combines vector search across ConceptKnown / Analogy / Confusion / MentalFrame plus 1–3 hop graph traversal from matched concepts.',
      '',
      'Returns: matched concepts (with decayed mastery + depth), related concepts (via traversal), analogies the user uses for nearby concepts, prior confusions, frames, preferences, and a deterministic summary string.',
      '',
      'Use this for the cheap one-shot read. For deep exploration, compose search_by_topic + get_node + get_neighbors + get_signals.',
    ].join('\n'),
    inputSchema: QueryUserModelInput.shape,
  },
  async (args) => {
    const result = await queryUserModel(args as QueryUserModelInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.registerTool(
  'get_user_summary',
  {
    title: 'Loom: get user summary',
    description:
      'High-level snapshot of who this user is as a learner: concept counts by label and by depth, top-mastery concepts, most recently reinforced, recent episodes, and active preferences. Cheap call — useful for context-setting at the start of a session.',
    inputSchema: GetUserSummaryInput.shape,
  },
  async () => {
    const result = await getUserSummary();
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

// ---------- read: exploration primitives ----------

server.registerTool(
  'search_by_topic',
  {
    title: 'Loom: search by topic (vector)',
    description:
      'Semantic search across embedded labels. Embeds the query, ranks nodes by cosine similarity. Optional labels filter scopes to a subset (e.g. ["Analogy"] to find only analogies near a concept).',
    inputSchema: SearchByTopicInput.shape,
  },
  async (args) => {
    const result = await searchByTopic(args as SearchByTopicInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.registerTool(
  'get_node',
  {
    title: 'Loom: get node by id',
    description:
      'Full node payload (with decayed mastery for Concepts) plus a summary of all incident edges (in and out). Use after search_by_topic or query_user_model when you need full detail on a single node.',
    inputSchema: GetNodeInput.shape,
  },
  async (args) => {
    const result = await getNode(args as GetNodeInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.registerTool(
  'get_neighbors',
  {
    title: 'Loom: get neighbors (graph traversal)',
    description:
      'Bounded traversal from a node, returning nodes and edges. Filter by edge_types (e.g. ["PREREQUISITE_OF","USES_ANALOGY"]), depth (1–4), and direction (in / out / both). Edges come back as {from_id, to_id, type} so structure is visible.',
    inputSchema: GetNeighborsInput.shape,
  },
  async (args) => {
    const result = await getNeighbors(args as GetNeighborsInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

server.registerTool(
  'get_signals',
  {
    title: 'Loom: get signals (audit trail)',
    description:
      'Why does the model think you know X? Returns the chronological list of signals (evidence + delta + depth observed + episode) that produced the current mastery / depth on a concept.',
    inputSchema: GetSignalsInput.shape,
  },
  async (args) => {
    const result = await getSignals(args as GetSignalsInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

// ---------- maintenance ----------

server.registerTool(
  'audit_graph',
  {
    title: 'Loom: audit graph health',
    description: [
      'Read-only graph health check. Runs five checks and returns prioritized findings:',
      '- open_confusions: Confusion nodes with status=open',
      '- stale_but_high: stored mastery >= 0.7 but decayed < 0.4 (knew well, forgotten)',
      '- embedding_duplicates: concept pairs with cosine >= duplicate_threshold (default 0.92)',
      '- orphans: concepts with no edges to other concepts (only Episode/Signal connections)',
      '- empty_summaries: concepts with no user_summary',
      '',
      'Each finding includes count, top examples, and a suggested_fix string the caller can show to the user. Never writes.',
    ].join('\n'),
    inputSchema: AuditGraphInput.shape,
  },
  async (args) => {
    const result = await auditGraph(args as AuditGraphInput);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

async function shutdown(): Promise<void> {
  try {
    await closeDriver();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await initSchema(getDriver());

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[loom] MCP server connected on stdio (schema initialized, 10 tools)');
