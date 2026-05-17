import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { runPing } from './ping.js';
import { closeDriver, getDriver } from './neo4j.js';
import { initSchema } from './schema.js';
import { updateUserModel, UpdateUserModelInput } from './update.js';
import { correctUserModel, CorrectUserModelInput } from './correct.js';

const server = new McpServer({
  name: 'loom',
  version: '0.1.0',
});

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

async function shutdown(): Promise<void> {
  try {
    await closeDriver();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Initialize schema before serving any tool — idempotent.
await initSchema(getDriver());

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[loom] MCP server connected on stdio (schema initialized)');
