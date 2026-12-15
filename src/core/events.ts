import type { MountStatus, TransferSnapshot } from './types.js';

export interface CloudHdEventMap {
  'transfer.updated': TransferSnapshot;
  'transfer.removed': { id: string };
  'accounts.updated': { reason: string };
  'volume.updated': { reason: string };
  'mount.updated': MountStatus;
  'object.updated': { objectId: string; reason: string };
}

type Handler<K extends keyof CloudHdEventMap> = (payload: CloudHdEventMap[K]) => void;

export class EventBus {
  private readonly handlers = new Map<keyof CloudHdEventMap, Set<Handler<never>>>();

  on<K extends keyof CloudHdEventMap>(event: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<never>);
    return () => set?.delete(handler as Handler<never>);
  }

  emit<K extends keyof CloudHdEventMap>(event: K, payload: CloudHdEventMap[K]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        (handler as Handler<K>)(payload);
      } catch {
        /* listeners must never break transfers */
      }
    }
  }
}
