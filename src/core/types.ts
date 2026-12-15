export type ProviderId = 'google_drive' | 'local';

export type AccountStatus = 'ready' | 'token_expired' | 'quota_unknown' | 'error';

export interface Account {
  id: string;
  provider: ProviderId;
  label: string;
  email: string;
  refreshTokenEnc: string | null;
  accessToken: string | null;
  tokenExpiresAt: number | null;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  quotaCheckedAt: number | null;
  status: AccountStatus;
  createdAt: number;
  updatedAt: number;
}

export interface PublicAccount {
  id: string;
  provider: ProviderId;
  label: string;
  email: string;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  freeBytes: number;
  usedPercent: number;
  status: AccountStatus;
  quotaCheckedAt: number | null;
}

export type ObjectStatus = 'uploading' | 'completed' | 'failed' | 'deleting';

export interface ObjectRecord {
  id: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  chunkSizeBytes: number;
  totalChunks: number;
  status: ObjectStatus;
  createdAt: number;
  completedAt: number | null;
}

export type ChunkStatus = 'pending' | 'uploading' | 'uploaded' | 'failed';

export interface ChunkRecord {
  id: string;
  objectId: string;
  idx: number;
  sizeBytes: number;
  sha256: string;
  accountId: string;
  remoteFileId: string | null;
  remoteFolderId: string | null;
  uploadedBytes: number;
  status: ChunkStatus;
  createdAt: number;
  uploadedAt: number | null;
}

export type EntryKind = 'file' | 'folder';

export interface EntryRecord {
  id: string;
  parentId: string | null;
  name: string;
  kind: EntryKind;
  objectId: string | null;
  sizeBytes: number;
  mtime: number;
  ctime: number;
}

export interface PlanChunk {
  index: number;
  offset: number;
  size: number;
  accountId: string;
}

export interface PlanAccount {
  id: string;
  freeBytes: number;
}

export interface ChunkPlan {
  chunkSizeBytes: number;
  totalBytes: number;
  chunks: PlanChunk[];
  perAccount: Record<string, number>;
}

export type TransferDirection = 'upload' | 'download';

export type TransferPhase =
  | 'queued'
  | 'preparing'
  | 'hashing'
  | 'planning'
  | 'receiving'
  | 'uploading'
  | 'downloading'
  | 'verifying'
  | 'merging'
  | 'finalizing'
  | 'completed'
  | 'failed';

export type TransferStatus = 'active' | 'completed' | 'failed';

export interface TransferSnapshot {
  id: string;
  direction: TransferDirection;
  name: string;
  phase: TransferPhase;
  status: TransferStatus;
  bytes: number;
  total: number;
  speedBps: number;
  etaSeconds: number | null;
  startedAt: number;
  updatedAt: number;
  completedAt: number | null;
  objectId: string | null;
  error: string | null;
}

export interface VolumeStats {
  capacityBytes: number;
  usedBytes: number;
  freeBytes: number;
  accounts: number;
  files: number;
  folders: number;
}

export interface MountStatus {
  state: 'stopped' | 'starting' | 'mounted' | 'error' | 'unsupported';
  platform: NodeJS.Platform;
  target: string | null;
  mountPoint: string | null;
  driveLetter: string | null;
  message: string | null;
  rcloneVersion: string | null;
  updatedAt: number;
}

export type DoctorLevel = 'ok' | 'warn' | 'error';

export interface DoctorItem {
  id: string;
  label: string;
  level: DoctorLevel;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  platform: NodeJS.Platform;
  arch: string;
  node: string;
  items: DoctorItem[];
  generatedAt: number;
}

export interface Quota {
  limitBytes: number;
  usedBytes: number;
}

export interface UploadedChunkRef {
  fileId: string;
  folderId: string;
}

export interface ChunkCredentials {
  account: Account;
  accessToken: string | null;
}
