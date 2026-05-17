import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { runPing } from './ping.js';
import { closeDriver } from './neo4j.js';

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
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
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

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[loom] MCP server connected on stdio');
