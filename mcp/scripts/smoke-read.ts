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
      const r = pending.get((msg as { id: number }).id);
      if (r) {
        pending.delete((msg as { id: number }).id);
        r(msg);
      }
    }
  } catch {}
});

function sendNotification(method: string): void {
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params: {} }) + '\n');
}

function send<T = unknown>(method: string, params: unknown): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, (msg) => resolve(msg as T));
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`req ${id} ${method} timed out`));
      }
    }, 30_000);
  });
}

function extractToolResult(envelope: unknown): unknown {
  const text = (envelope as { result?: { content?: Array<{ text?: string }> } })?.result?.content?.[0]?.text;
  if (!text) return envelope;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function show(label: string, envelope: unknown): unknown {
  const parsed = extractToolResult(envelope);
  console.log(`\n--- ${label} ---`);
  console.log(JSON.stringify(parsed, null, 2));
  return parsed;
}

async function main(): Promise<void> {
  await send('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'smoke-read', version: '0.0.1' },
  });
  sendNotification('notifications/initialized');

  // Seed: two concepts that ARE forced distinct, an analogy, a prereq edge, a signal
  show(
    'seed: update_user_model (KG, Cypher) + analogy + signal + edge',
    await send('tools/call', {
      name: 'update_user_model',
      arguments: {
        episode: { source: 'manual', title: 'smoke-read seed' },
        concepts: [
          {
            name: 'Knowledge Graph',
            user_summary: 'a graph of facts and concepts with typed relations',
            initial_mastery: 0.6,
            initial_depth: 'EXPLAIN',
          },
          {
            name: 'Cypher',
            user_summary: 'query language for graph databases like Neo4j',
            initial_mastery: 0.4,
            initial_depth: 'RECOGNIZE',
            force_new: true,
          },
        ],
        analogies: [
          {
            description: 'a knowledge graph is like a typed-link wikipedia',
            from_concept: 'Knowledge Graph',
            to_concept: 'Cypher',
            strength: 0.7,
          },
        ],
        signals: [
          {
            concept: 'Knowledge Graph',
            evidence: 'explained edge direction back to me',
            delta: 0.15,
            depth_observed: 'EXPLAIN',
          },
        ],
        edges: [
          {
            type: 'PREREQUISITE_OF',
            from: { label: 'ConceptKnown', name: 'Knowledge Graph' },
            to: { label: 'ConceptKnown', name: 'Cypher' },
          },
        ],
      },
    })
  );

  // Seed a preference too
  await send('tools/call', {
    name: 'correct_user_model',
    arguments: {
      input: {
        action: 'set_preference',
        target: { dimension: 'explanation_style' },
        value: { value: 'code-first', confidence: 0.9 },
        reason: 'always learns better from code first',
      },
    },
  });

  // ---- read tests ----

  show('get_user_summary', await send('tools/call', { name: 'get_user_summary', arguments: {} }));

  show(
    'search_by_topic("graph query language")',
    await send('tools/call', {
      name: 'search_by_topic',
      arguments: { query: 'graph query language', top_k: 5 },
    })
  );

  show(
    'search_by_topic("graph query language", labels=["Analogy"])',
    await send('tools/call', {
      name: 'search_by_topic',
      arguments: { query: 'graph query language', labels: ['Analogy'], top_k: 5 },
    })
  );

  const q = (await send('tools/call', {
    name: 'query_user_model',
    arguments: { topic: 'graph databases', hops: 2 },
  })) as unknown;
  const qParsed = show('query_user_model("graph databases")', q) as {
    matched_concepts?: Array<{ id: string }>;
  };

  const firstId = qParsed.matched_concepts?.[0]?.id;
  if (!firstId) {
    console.error('no matched_concepts; remaining read tests skipped');
  } else {
    show(
      `get_node(${firstId})`,
      await send('tools/call', { name: 'get_node', arguments: { id: firstId } })
    );
    show(
      `get_neighbors(${firstId}, depth=2)`,
      await send('tools/call', {
        name: 'get_neighbors',
        arguments: { id: firstId, depth: 2 },
      })
    );
    show(
      `get_signals(${firstId})`,
      await send('tools/call', {
        name: 'get_signals',
        arguments: { concept_id: firstId, limit: 10 },
      })
    );
  }

  proc.kill('SIGTERM');
  process.exit(0);
}

main().catch((e) => {
  console.error('smoke-read failed:', e);
  proc.kill('SIGTERM');
  process.exit(1);
});
