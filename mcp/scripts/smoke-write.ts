import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const proc = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: process.cwd(),
  stdio: ['pipe', 'pipe', 'inherit'],
});

const rl = createInterface({ input: proc.stdout });

const pending = new Map<number, (msg: unknown) => void>();
let nextId = 1;

rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if (typeof msg === 'object' && msg !== null && 'id' in msg) {
      const resolver = pending.get((msg as { id: number }).id);
      if (resolver) {
        pending.delete((msg as { id: number }).id);
        resolver(msg);
      }
    }
  } catch {
    /* ignore non-json */
  }
});

function sendNotification(method: string, params: unknown = {}): void {
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

function sendRequest<T = unknown>(method: string, params: unknown = {}): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, (msg) => resolve(msg as T));
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`request ${id} (${method}) timed out`));
      }
    }, 30_000);
  });
}

function showResponse(label: string, msg: unknown): void {
  console.log(`\n--- ${label} ---`);
  console.log(JSON.stringify(msg, null, 2));
}

async function main(): Promise<void> {
  // 0. initialize
  showResponse(
    'initialize',
    await sendRequest('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'smoke-write', version: '0.0.1' },
    })
  );
  sendNotification('notifications/initialized');

  // 1. first ingest — expect creates
  showResponse(
    'update #1 — first ingest (expect creates)',
    await sendRequest('tools/call', {
      name: 'update_user_model',
      arguments: {
        episode: { source: 'manual', title: 'smoke write #1', summary: 'first ingest' },
        concepts: [
          {
            name: 'Knowledge Graph',
            user_summary: 'a graph of facts/concepts and their relations',
            type_hint: 'data structure',
            initial_mastery: 0.3,
            initial_depth: 'RECOGNIZE',
          },
          {
            name: 'Neo4j',
            user_summary: 'open-source native graph database',
            type_hint: 'tool',
            initial_mastery: 0.5,
            initial_depth: 'EXPLAIN',
          },
        ],
        analogies: [
          {
            description: 'a knowledge graph is like a wikipedia where every link is typed',
            from_concept: 'Knowledge Graph',
            to_concept: 'Neo4j',
            strength: 0.6,
          },
        ],
        signals: [
          {
            concept: 'Knowledge Graph',
            evidence: 'explained the difference between nodes and edges back to me',
            delta: 0.2,
            depth_observed: 'EXPLAIN',
          },
        ],
        edges: [
          {
            type: 'PREREQUISITE_OF',
            from: { label: 'ConceptKnown', name: 'Knowledge Graph' },
            to: { label: 'ConceptKnown', name: 'Neo4j' },
          },
        ],
      },
    })
  );

  // 2. resolve the disambiguation Neo4j hit by forcing new
  showResponse(
    'update #1b — resolve disambiguation: force_new Neo4j',
    await sendRequest('tools/call', {
      name: 'update_user_model',
      arguments: {
        episode: {
          source: 'manual',
          title: 'smoke write #1b',
          summary: 'force_new resolution',
        },
        concepts: [
          {
            name: 'Neo4j',
            user_summary: 'open-source native graph database',
            type_hint: 'tool',
            initial_mastery: 0.5,
            initial_depth: 'EXPLAIN',
            force_new: true,
          },
        ],
        edges: [
          {
            type: 'PREREQUISITE_OF',
            from: { label: 'ConceptKnown', name: 'Knowledge Graph' },
            to: { label: 'ConceptKnown', name: 'Neo4j' },
          },
        ],
      },
    })
  );

  // 3. re-ingest — expect merges (tier 1: exact name)
  showResponse(
    'update #2 — re-ingest same names (expect merges)',
    await sendRequest('tools/call', {
      name: 'update_user_model',
      arguments: {
        episode: { source: 'manual', title: 'smoke write #2', summary: 're-ingest' },
        concepts: [{ name: 'Knowledge Graph', user_summary: 'updated summary' }],
        signals: [{ concept: 'Knowledge Graph', evidence: 'reviewed', delta: 0.1 }],
      },
    })
  );

  // 3. soft-delete a node
  showResponse(
    'correct — soft_delete Neo4j',
    await sendRequest('tools/call', {
      name: 'correct_user_model',
      arguments: {
        input: {
          action: 'soft_delete',
          target: { label: 'ConceptKnown', name: 'Neo4j' },
          reason: 'smoke test cleanup',
        },
      },
    })
  );

  // 4. set a preference
  showResponse(
    'correct — set_preference explanation_style=code-first',
    await sendRequest('tools/call', {
      name: 'correct_user_model',
      arguments: {
        input: {
          action: 'set_preference',
          target: { dimension: 'explanation_style' },
          value: { value: 'code-first', confidence: 0.9 },
          reason: 'always learns better from code first',
        },
      },
    })
  );

  proc.kill('SIGTERM');
  process.exit(0);
}

main().catch((e) => {
  console.error('smoke failed:', e);
  proc.kill('SIGTERM');
  process.exit(1);
});
