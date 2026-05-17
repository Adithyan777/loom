import { Ollama } from 'ollama';

const ollama = new Ollama({
  host: process.env.OLLAMA_HOST ?? 'http://localhost:11434',
});

export interface EmbedOptions {
  model?: string;
  dimensions?: number;
}

export async function embed(text: string, opts: EmbedOptions = {}): Promise<number[]> {
  const model = opts.model ?? process.env.OLLAMA_EMBED_MODEL ?? 'nomic-embed-text';
  const res = await ollama.embed({
    model,
    input: text,
    ...(opts.dimensions ? { dimensions: opts.dimensions } : {}),
  });
  return res.embeddings[0];
}

/** Normalized embedding text for a labelled node. Keeps embedding space consistent across calls. */
export function embeddingText(label: string, parts: { name?: string; summary?: string; description?: string }): string {
  const head = parts.name ?? parts.description ?? '';
  const body = parts.summary ?? '';
  return `[${label}] ${head}${body ? `\n${body}` : ''}`.trim();
}
