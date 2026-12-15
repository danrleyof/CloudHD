import type { EventBus } from './events.js';
import type {
  TransferDirection,
  TransferPhase,
  TransferSnapshot,
  TransferStatus,
} from './types.js';
import { uuid } from './util.js';

interface InternalTransfer extends TransferSnapshot {
  samples: Array<{ at: number; bytes: number }>;
  lastEmit: number;
}

const HISTORY_LIMIT = 20;

export class TransferManager {
  private readonly transfers = new Map<string, InternalTransfer>();

  constructor(private readonly events: EventBus) {}

  start(input: {
    direction: TransferDirection;
    name: string;
    total: number;
    phase?: TransferPhase;
    objectId?: string | null;
  }): string {
    const now = Date.now();
    const transfer: InternalTransfer = {
      id: uuid(),
      direction: input.direction,
      name: input.name,
      phase: input.phase ?? 'preparing',
      status: 'active',
      bytes: 0,
      total: Math.max(0, input.total),
      speedBps: 0,
      etaSeconds: null,
      startedAt: now,
      updatedAt: now,
      completedAt: null,
      objectId: input.objectId ?? null,
      error: null,
      samples: [{ at: now, bytes: 0 }],
      lastEmit: 0,
    };
    this.transfers.set(transfer.id, transfer);
    this.prune();
    this.emit(transfer, true);
    return transfer.id;
  }

  update(
    id: string,
    patch: Partial<Pick<TransferSnapshot, 'phase' | 'bytes' | 'total' | 'objectId' | 'error'>>,
    force = false,
  ): void {
    const transfer = this.transfers.get(id);
    if (!transfer || transfer.status !== 'active') return;
    const now = Date.now();
    if (patch.phase) transfer.phase = patch.phase;
    if (patch.total !== undefined) transfer.total = Math.max(0, patch.total);
    if (patch.bytes !== undefined) {
      transfer.bytes = Math.max(0, Math.min(patch.total ?? transfer.total, patch.bytes));
    }
    if (patch.objectId !== undefined) transfer.objectId = patch.objectId;
    if (patch.error !== undefined) transfer.error = patch.error;
    transfer.updatedAt = now;

    transfer.samples.push({ at: now, bytes: transfer.bytes });
    while (transfer.samples.length > 2 && now - (transfer.samples[0]?.at ?? now) > 5_000) {
      transfer.samples.shift();
    }
    const first = transfer.samples[0];
    if (first && now > first.at + 250) {
      const speed = ((transfer.bytes - first.bytes) * 1000) / (now - first.at);
      transfer.speedBps = Math.max(0, speed);
      const remaining = Math.max(0, transfer.total - transfer.bytes);
      transfer.etaSeconds = transfer.speedBps > 1 ? Math.ceil(remaining / transfer.speedBps) : null;
    }

    if (force || now - transfer.lastEmit >= 100 || transfer.bytes >= transfer.total) {
      this.emit(transfer, force);
    }
  }

  complete(id: string, bytes?: number, objectId?: string | null): void {
    const transfer = this.transfers.get(id);
    if (!transfer) return;
    transfer.status = 'completed';
    transfer.phase = 'completed';
    transfer.bytes = bytes ?? transfer.total;
    transfer.total = Math.max(transfer.total, transfer.bytes);
    transfer.completedAt = Date.now();
    transfer.updatedAt = transfer.completedAt;
    transfer.etaSeconds = 0;
    if (objectId !== undefined) transfer.objectId = objectId;
    this.emit(transfer, true);
  }

  fail(id: string, message: string): void {
    const transfer = this.transfers.get(id);
    if (!transfer) return;
    transfer.status = 'failed';
    transfer.phase = 'failed';
    transfer.error = message;
    transfer.completedAt = Date.now();
    transfer.updatedAt = transfer.completedAt;
    this.emit(transfer, true);
  }

  active(): TransferSnapshot[] {
    return [...this.transfers.values()]
      .filter((transfer) => transfer.status === 'active')
      .map((transfer) => this.snapshot(transfer));
  }

  recent(): TransferSnapshot[] {
    return [...this.transfers.values()]
      .map((transfer) => this.snapshot(transfer))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  hasActive(): boolean {
    return [...this.transfers.values()].some((transfer) => transfer.status === 'active');
  }

  private emit(transfer: InternalTransfer, force: boolean): void {
    if (!force && Date.now() - transfer.lastEmit < 100) return;
    transfer.lastEmit = Date.now();
    this.events.emit('transfer.updated', this.snapshot(transfer));
  }

  private snapshot(transfer: InternalTransfer): TransferSnapshot {
    return {
      id: transfer.id,
      direction: transfer.direction,
      name: transfer.name,
      phase: transfer.phase,
      status: transfer.status,
      bytes: transfer.bytes,
      total: transfer.total,
      speedBps: transfer.speedBps,
      etaSeconds: transfer.etaSeconds,
      startedAt: transfer.startedAt,
      updatedAt: transfer.updatedAt,
      completedAt: transfer.completedAt,
      objectId: transfer.objectId,
      error: transfer.error,
    };
  }

  private prune(): void {
    const finished = [...this.transfers.values()]
      .filter((transfer) => transfer.status !== 'active')
      .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
    while (finished.length > HISTORY_LIMIT) {
      const oldest = finished.shift();
      if (oldest) this.transfers.delete(oldest.id);
    }
  }
}

export function normalizeStatus(status: TransferStatus): TransferStatus {
  return status;
}
