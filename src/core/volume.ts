import { readFile, rm } from 'node:fs/promises';
import type { AccountManager } from './accounts.js';
import type { EntryStore } from './db/entries.js';
import type { ObjectStore } from './db/objects.js';
import type { EventBus } from './events.js';
import type { Logger } from './logger.js';
import type { ManifestStore } from './manifest.js';
import type { AppPaths } from './paths.js';
import type { Downloader } from './transfer/downloader.js';
import type { ChunkRecord, EntryRecord, ObjectRecord, VolumeStats } from './types.js';
import { ConflictError, NotFoundError, errorMessage } from './errors.js';
import path from 'node:path';

export class VolumeService {
  constructor(
    private readonly paths: AppPaths,
    private readonly entries: EntryStore,
    private readonly objects: ObjectStore,
    private readonly accounts: AccountManager,
    private readonly downloader: Downloader,
    private readonly manifests: ManifestStore,
    private readonly events: EventBus,
    private readonly logger: Logger,
  ) {}

  root(): EntryRecord {
    return this.entries.root();
  }

  resolve(segments: string[]): EntryRecord | null {
    return this.entries.resolve(segments);
  }

  require(segments: string[]): EntryRecord {
    const entry = this.resolve(segments);
    if (!entry) throw new NotFoundError('Caminho não encontrado no CloudHD.');
    return entry;
  }

  children(entryId: string): EntryRecord[] {
    return this.entries.children(entryId);
  }

  stats(): VolumeStats {
    return {
      capacityBytes: this.accounts.capacityBytes(),
      usedBytes: this.accounts.usedBytes(),
      freeBytes: this.accounts.freeBytes(),
      accounts: this.accounts.list().length,
      files: this.entries.countByKind('file'),
      folders: Math.max(0, this.entries.countByKind('folder') - 1),
    };
  }

  createFolder(parentId: string, name: string): EntryRecord {
    const folder = this.entries.createFolder(parentId, name);
    this.events.emit('volume.updated', { reason: 'folder_created' });
    return folder;
  }

  publishFile(
    parentId: string,
    name: string,
    object: ObjectRecord,
    mtime = Date.now(),
  ): EntryRecord {
    const { entry, previousObjectId } = this.entries.upsertFile(
      parentId,
      name,
      object.id,
      object.sizeBytes,
      mtime,
    );
    this.events.emit('object.updated', { objectId: object.id, reason: 'published' });
    this.events.emit('volume.updated', { reason: 'file_published' });
    if (previousObjectId && previousObjectId !== object.id) {
      void this.deleteObjectById(previousObjectId).catch((error) => {
        this.logger.warn('Objeto substituído não pôde ser apagado', {
          objectId: previousObjectId,
          error: errorMessage(error),
        });
      });
    }
    return entry;
  }

  async deleteEntry(entryId: string): Promise<void> {
    const entry = this.entries.get(entryId);
    if (!entry) throw new NotFoundError('Entrada não encontrada.');
    if (!entry.parentId) throw new ConflictError('A raiz do CloudHD não pode ser apagada.');

    const tree = this.entries.descendants(entryId);
    const objectIds = [
      ...new Set(
        tree
          .filter((item) => item.kind === 'file' && item.objectId)
          .map((item) => item.objectId as string),
      ),
    ];

    // Delete remote data before local metadata. If the network fails, the entry
    // remains visible and the user can retry instead of silently losing the map.
    for (const objectId of objectIds) {
      const object = this.objects.get(objectId);
      if (!object) continue;
      await this.downloader.deleteRemoteObject(object);
    }

    for (const objectId of objectIds) {
      this.objects.delete(objectId);
    }
    this.entries.delete(entryId);
    this.events.emit('volume.updated', { reason: 'entry_deleted' });
    this.events.emit('object.updated', { objectId: entryId, reason: 'entry_deleted' });
  }

  async deleteObjectById(objectId: string): Promise<void> {
    const object = this.objects.get(objectId);
    if (!object) return;
    await this.downloader.deleteRemoteObject(object);
    this.objects.delete(objectId);
    this.events.emit('volume.updated', { reason: 'object_deleted' });
  }

  async rename(
    entryId: string,
    newParentId: string,
    newName: string,
    overwrite = false,
  ): Promise<EntryRecord> {
    const destination = this.entries.findChild(newParentId, newName);
    const previousObject = overwrite && destination?.kind === 'file' ? destination.objectId : null;
    const renamed = this.entries.rename(entryId, newParentId, newName, overwrite);
    if (previousObject) {
      void this.deleteObjectById(previousObject).catch((error) => {
        this.logger.warn('Objeto sobrescrito não pôde ser apagado', {
          objectId: previousObject,
          error: errorMessage(error),
        });
      });
    }
    this.events.emit('volume.updated', { reason: 'entry_renamed' });
    return renamed;
  }

  objectWithChunks(objectId: string): { object: ObjectRecord; chunks: ChunkRecord[] } {
    const object = this.objects.get(objectId);
    if (!object) throw new NotFoundError('Objeto não encontrado.');
    return { object, chunks: this.objects.chunks(objectId) };
  }

  async verify(objectId: string): Promise<{ ok: boolean; missing: number[] }> {
    return this.downloader.verifyObject(objectId);
  }

  async exportManifest(objectId: string): Promise<string> {
    return readFile(this.manifests.pathFor(objectId), 'utf8');
  }

  manifestPath(objectId: string): string {
    return this.manifests.pathFor(objectId);
  }

  async cleanupStale(): Promise<void> {
    for (const object of this.objects.activeObjects()) {
      this.objects.setStatus(object.id, 'failed');
      await rm(path.join(this.paths.spoolDir, object.id), { recursive: true, force: true }).catch(
        () => undefined,
      );
      this.logger.warn('Objeto interrompido marcado como falho', { objectId: object.id });
    }
  }

  findByName(name: string): EntryRecord[] {
    return this.entries.all().filter((entry) => entry.name === name);
  }

  allEntries(): EntryRecord[] {
    return this.entries.all();
  }

  objectsStore(): ObjectStore {
    return this.objects;
  }

  entriesStore(): EntryStore {
    return this.entries;
  }
}
