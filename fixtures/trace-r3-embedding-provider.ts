/**
 * R3-2 real embedding-provider health trace.
 *
 * It sends two harmless fixed strings to the explicitly configured provider,
 * verifies the configured vector contract, and never prints credentials,
 * request text, or vector values.
 */
import { loadConfig } from '../src/runtime/config/config.js';
import { createEmbeddingClient } from '../src/runtime/llm/client.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isL2Normalized(vector: Float32Array): boolean {
  let squaredNorm = 0;
  for (const value of vector) squaredNorm += value * value;
  return Math.abs(squaredNorm - 1) < 0.002;
}

async function main(): Promise<void> {
  const config = loadConfig();
  assert(config.embedding, 'Set EMBEDDING_ENABLED=true and the required EMBEDDING_* variables before running this trace.');
  const embedding = createEmbeddingClient(config.embedding.provider, {
    apiKey: config.embedding.apiKey,
    baseURL: config.embedding.baseURL,
    model: config.embedding.model,
    dimensions: config.embedding.dimensions,
    version: config.embedding.version,
    timeoutMs: config.embedding.timeoutMs,
    retry: config.retry,
  });
  const vectors = await embedding.embedDocuments([
    'Sellgent embedding provider health check.',
    'Local semantic retrieval index validation.',
  ]);
  assert(vectors.length === 2, 'Embedding provider returned an unexpected vector count.');
  assert(vectors.every((vector) => vector.length === config.embedding!.dimensions), 'Embedding provider returned an unexpected dimension.');
  assert(vectors.every(isL2Normalized), 'Embedding client did not return L2-normalized vectors.');
  const queryVector = await embedding.embedQuery('Retrieve evidence for a browser task.');
  assert(queryVector.length === config.embedding.dimensions, 'Embedding query returned an unexpected dimension.');
  assert(isL2Normalized(queryVector), 'Embedding query was not L2-normalized.');

  console.log(JSON.stringify({
    provider: embedding.contract.provider,
    model: embedding.contract.model,
    dimensions: embedding.contract.dimensions,
    vectors: vectors.length,
    inputSemantics: embedding.contract.inputSemantics,
    normalized: true,
  }));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
