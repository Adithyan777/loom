import { pingNeo4j, type Neo4jPing } from './neo4j.js';
import { embed } from './embed.js';

export type OllamaPing =
  | { ok: true; model: string; embedding_dim: number }
  | { ok: false; error: string };

export interface PingResult {
  neo4j: Neo4jPing;
  ollama: OllamaPing;
  ts: string;
}

export async function runPing(): Promise<PingResult> {
  const ts = new Date().toISOString();
  const neo = await pingNeo4j();

  let ollamaResult: OllamaPing;
  try {
    const model = process.env.OLLAMA_EMBED_MODEL ?? 'nomic-embed-text';
    const vec = await embed('hello', { model });
    ollamaResult = { ok: true, model, embedding_dim: vec.length };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    ollamaResult = { ok: false, error };
  }

  return { neo4j: neo, ollama: ollamaResult, ts };
}
