import { InsufficientSpaceError, ValidationError } from './errors.js';
import { CHUNK_ALIGNMENT } from './config.js';
import type { ChunkPlan, PlanAccount, PlanChunk } from './types.js';
import { formatBytes } from './util.js';

export function alignChunkSize(value: number): number {
  const aligned = Math.floor(value / CHUNK_ALIGNMENT) * CHUNK_ALIGNMENT;
  return Math.max(CHUNK_ALIGNMENT, aligned);
}

/**
 * Distributes sequential chunks across accounts using real free space.
 * The planner is deliberately conservative: a per-account safety margin is
 * never planned, because Google Drive quota is shared with Gmail and Photos and
 * stale quota reads are common.
 */
export function planChunks(
  sizeBytes: number,
  accounts: PlanAccount[],
  chunkSizeBytes: number,
  safetyMarginBytes: number,
): ChunkPlan {
  if (sizeBytes < 0 || !Number.isSafeInteger(sizeBytes)) {
    throw new ValidationError('Tamanho de arquivo inválido.');
  }
  const chunkSize = alignChunkSize(chunkSizeBytes);
  if (chunkSize <= 0) throw new ValidationError('Tamanho de pedaço inválido.');

  const usable = accounts
    .map((account) => ({
      id: account.id,
      available: Math.max(0, account.freeBytes - safetyMarginBytes),
    }))
    .filter((account) => account.available > 0)
    .sort((a, b) => b.available - a.available);

  const totalAvailable = usable.reduce((sum, account) => sum + account.available, 0);
  if (sizeBytes > totalAvailable) {
    throw new InsufficientSpaceError(sizeBytes, totalAvailable);
  }

  if (sizeBytes === 0) {
    return { chunkSizeBytes: chunkSize, totalBytes: 0, chunks: [], perAccount: {} };
  }

  const chunks: PlanChunk[] = [];
  const perAccount: Record<string, number> = {};
  let offset = 0;
  let index = 0;

  while (offset < sizeBytes) {
    const size = Math.min(chunkSize, sizeBytes - offset);
    const target = usable.find((account) => account.available >= size);
    if (!target) {
      // A chunk larger than every remaining account. Pick the account with the
      // most space and split the chunk if needed, keeping the 256 KiB alignment.
      const richest = usable.reduce<{ id: string; available: number } | null>(
        (best, account) => (!best || account.available > best.available ? account : best),
        null,
      );
      if (!richest || richest.available <= 0) {
        throw new InsufficientSpaceError(sizeBytes, totalAvailable);
      }
      const splitSize = Math.min(size, alignChunkSize(richest.available));
      if (splitSize <= 0) throw new InsufficientSpaceError(sizeBytes, totalAvailable);
      chunks.push({ index, offset, size: splitSize, accountId: richest.id });
      perAccount[richest.id] = (perAccount[richest.id] ?? 0) + splitSize;
      richest.available -= splitSize;
      offset += splitSize;
      index += 1;
      continue;
    }

    chunks.push({ index, offset, size, accountId: target.id });
    perAccount[target.id] = (perAccount[target.id] ?? 0) + size;
    target.available -= size;
    offset += size;
    index += 1;
  }

  return { chunkSizeBytes: chunkSize, totalBytes: sizeBytes, chunks, perAccount };
}

export function describePlan(plan: ChunkPlan, accountLabels: Record<string, string>): string {
  const lines = plan.chunks.map(
    (chunk) =>
      `  #${String(chunk.index).padStart(3, '0')} ${formatBytes(chunk.size).padStart(9)} → ${
        accountLabels[chunk.accountId] ?? chunk.accountId
      }`,
  );
  return [`Plano: ${plan.chunks.length} pedaços, ${formatBytes(plan.totalBytes)}`, ...lines].join(
    '\n',
  );
}
