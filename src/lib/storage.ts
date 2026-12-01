import * as lancedb from '@lancedb/lancedb';
import { Schema, Field, Utf8, Int32, Int64, Float32, FixedSizeList, Bool } from 'apache-arrow';
import { Buffer } from 'buffer';
import { getDBPath, getMeta, setMeta } from './config.js';
import {
  mergeInsert,
  updateRows,
  deleteRows,
  createFTSIndex,
  vectorSearchQuery,
  ftsSearchQuery,
  queryToArray,
  queryWhereToArray,
  querySelectToArray,
} from './lance-helpers.js';

export interface Repo {
  id: number;
  full_name: string;
  name: string;
  description: string;
  html_url: string;
  homepage: string;
  language: string;
  topics: string;       // JSON array string
  topics_text?: string;
  topics_key?: string;
  stars_count: number;
  forks_count: number;
  starred_at: string;
  updated_at: string;
  starred_at_ts?: number;
  updated_at_ts?: number;
  has_embedding?: boolean;
  vector?: number[] | Float32Array;    // embedding, zeros if not yet generated
}

export type EmbeddingRepo = Pick<Repo, 'full_name' | 'name' | 'description' | 'topics' | 'language'>;

// What github.ts hands us (topics is string[], vector optional)
export interface RepoInput {
  id: number;
  full_name: string;
  name: string;
  description: string;
  html_url: string;
  homepage: string;
  language: string;
  topics: string[];
  stars_count: number;
  forks_count: number;
  starred_at: string;
  updated_at: string;
  vector?: number[] | Float32Array;
}

const TABLE_NAME = 'repos';
export const EMBEDDING_DIM = 1024; // Xenova/bge-m3 q8
const BASE_SCHEMA_VERSION = 1;
const CURRENT_SCHEMA_VERSION = 5;

let _db: lancedb.Connection | null = null;
let _table: lancedb.Table | null = null;
let _hasEmbeddings: boolean | null = null;
let _ftsIndexReady = false;
let _ftsFallbackWarned = false;
let _schemaReady = false;
const SEARCH_RESULT_COLUMNS = [
  'id',
  'full_name',
  'name',
  'description',
  'html_url',
  'homepage',
  'language',
  'topics',
  'topics_text',
  'topics_key',
  'stars_count',
  'forks_count',
  'starred_at',
  'updated_at',
  'starred_at_ts',
  'updated_at_ts',
  'has_embedding',
] as const;

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

function toTopicsText(topics: string[]): string {
  return topics
    .map((topic) => topic.trim().toLowerCase())
    .filter(Boolean)
    .join(' ');
}

function normalizeTopicFilter(topic: string): string {
  return topic.trim().toLowerCase();
}

function topicKeyPart(topic: string): string {
  return Buffer.from(normalizeTopicFilter(topic), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function toTopicsKey(topics: string[]): string {
  const parts = topics
    .map(normalizeTopicFilter)
    .filter(Boolean)
    .map(topicKeyPart);
  return parts.length > 0 ? `|${parts.join('|')}|` : '';
}

function topicsTextFromSerialized(value: string): string {
  try {
    return toTopicsText(JSON.parse(value) as string[]);
  } catch {
    return value.trim().toLowerCase();
  }
}

function topicsKeyFromSerialized(value: string): string {
  try {
    return toTopicsKey(JSON.parse(value) as string[]);
  } catch {
    return toTopicsKey(value.split(/\s+/));
  }
}

function toEpochMillis(value: string): number {
  const millis = Date.parse(value);
  return Number.isNaN(millis) ? 0 : millis;
}

function toOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  return undefined;
}

function normalizeRepo(repo: Repo): Repo {
  const row = { ...repo } as Repo & { _distance?: unknown; _score?: unknown };
  delete row._distance;
  delete row._score;
  return {
    ...row,
    topics_text: row.topics_text ?? topicsTextFromSerialized(row.topics),
    topics_key: row.topics_key ?? topicsKeyFromSerialized(row.topics),
    starred_at_ts: toOptionalNumber(row.starred_at_ts),
    updated_at_ts: toOptionalNumber(row.updated_at_ts),
    has_embedding: row.has_embedding ?? false,
  };
}

function normalizeRepos(repos: Repo[]): Repo[] {
  return repos.map(normalizeRepo);
}

function buildFullNameWhereClause(fullNames: string[]): string | undefined {
  if (fullNames.length === 0) return undefined;
  return fullNames
    .map((fullName) => `full_name = '${escapeSqlString(fullName)}'`)
    .join(' OR ');
}

const MIGRATION_BATCH_SIZE = 500;

async function batchMergeInsert(table: lancedb.Table, rows: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < rows.length; i += MIGRATION_BATCH_SIZE) {
    const batch = rows.slice(i, i + MIGRATION_BATCH_SIZE);
    await mergeInsert(table, 'full_name', batch);
  }
}

function repoRecordToRow(repo: Repo, schemaVersion = CURRENT_SCHEMA_VERSION): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: repo.id,
    full_name: repo.full_name,
    name: repo.name,
    description: repo.description,
    html_url: repo.html_url,
    homepage: repo.homepage,
    language: repo.language,
    topics: repo.topics,
    starred_at: repo.starred_at,
    updated_at: repo.updated_at,
    stars_count: repo.stars_count,
    forks_count: repo.forks_count,
    vector: repo.vector === undefined
      ? new Float32Array(EMBEDDING_DIM)
      : Float32Array.from(repo.vector),
  };
  if (schemaVersion >= 2) {
    row.starred_at_ts = repo.starred_at_ts ?? toEpochMillis(repo.starred_at);
    row.updated_at_ts = repo.updated_at_ts ?? toEpochMillis(repo.updated_at);
  }
  if (schemaVersion >= 3) {
    row.topics_text = repo.topics_text ?? topicsTextFromSerialized(repo.topics);
  }
  if (schemaVersion >= 4) {
    row.has_embedding = repo.has_embedding ?? false;
  }
  if (schemaVersion >= 5) {
    row.topics_key = repo.topics_key ?? topicsKeyFromSerialized(repo.topics);
  }
  return row;
}

function hasNonZeroVector(vector?: ArrayLike<number>): boolean {
  if (!vector) return false;
  for (let i = 0; i < vector.length; i++) {
    if (vector[i] !== 0) return true;
  }
  return false;
}

function validateEmbeddingVector(vector: number[] | Float32Array, label: string): void {
  if (vector.length !== EMBEDDING_DIM) {
    throw new Error(`${label} must contain ${EMBEDDING_DIM} dimensions; received ${vector.length}.`);
  }
}

export interface RepoQueryFilters {
  language?: string;
  topic?: string;
  starredAfter?: string;
  starredBefore?: string;
}

function buildRepoWhereClause(filters: RepoQueryFilters): string | undefined {
  const conditions: string[] = [];
  if (filters.language) conditions.push(`lower(language) = lower('${escapeSqlString(filters.language)}')`);
  if (filters.topic) {
    const normalizedTopic = normalizeTopicFilter(filters.topic);
    if (normalizedTopic) {
      const topicKey = escapeSqlString(topicKeyPart(normalizedTopic));
      conditions.push(`topics_key LIKE '%|${topicKey}|%'`);
    }
  }
  if (filters.starredAfter) {
    conditions.push(`starred_at_ts >= ${toEpochMillis(filters.starredAfter)}`);
  }
  if (filters.starredBefore) {
    conditions.push(`starred_at_ts <= ${toEpochMillis(filters.starredBefore)}`);
  }
  return conditions.length > 0 ? conditions.join(' AND ') : undefined;
}

function matchesRepoFilters(repo: Repo, filters: RepoQueryFilters): boolean {
  if (filters.language && repo.language.toLowerCase() !== filters.language.toLowerCase()) {
    return false;
  }
  if (filters.topic) {
    const topic = normalizeTopicFilter(filters.topic);
    if (!topic) return true;
    const topicsKey = repo.topics_key ?? topicsKeyFromSerialized(repo.topics);
    if (!topicsKey.includes(`|${topicKeyPart(topic)}|`)) return false;
  }
  if (filters.starredAfter) {
    const after = toEpochMillis(filters.starredAfter);
    const starredAtTs = repo.starred_at_ts ?? toEpochMillis(repo.starred_at);
    if (starredAtTs < after) return false;
  }
  if (filters.starredBefore) {
    const before = toEpochMillis(filters.starredBefore);
    const starredAtTs = repo.starred_at_ts ?? toEpochMillis(repo.starred_at);
    if (starredAtTs > before) return false;
  }
  return true;
}

export function setHasEmbeddings(hasEmbeddings: boolean): void {
  _hasEmbeddings = hasEmbeddings;
  setMeta('has_embeddings', String(hasEmbeddings));
}

async function ensureFTSIndex(table: lancedb.Table): Promise<void> {
  if (_ftsIndexReady) return;

  try {
    // Only create missing FTS indexes; `replace: false` avoids rebuilding
    // existing indexes and creating new table versions on every CLI search.
    await createFTSIndex(table, { replace: false });
    _ftsIndexReady = true;
  } catch {
    // Transient failures leave the flag unset so the next search retries;
    // FTS search falls back to filter-based search until the index is ready.
  }
}

export async function optimizeTable(): Promise<void> {
  const table = await getTable();
  if (typeof table.optimize === 'function') {
    await table.optimize({ cleanupOlderThan: new Date() });
  }
}

async function getDB(): Promise<lancedb.Connection> {
  if (!_db) _db = await lancedb.connect(getDBPath());
  return _db;
}

async function ensureSchema(table: lancedb.Table): Promise<void> {
  if (_schemaReady) return;

  const storedVersion = Number.parseInt(getMeta('schema_version') ?? `${BASE_SCHEMA_VERSION}`, 10);
  let version = Number.isNaN(storedVersion) ? BASE_SCHEMA_VERSION : storedVersion;

  if (version < 2) {
    for (const column of [
      { name: 'starred_at_ts', valueSql: '0' },
      { name: 'updated_at_ts', valueSql: '0' },
    ]) {
      try {
        await table.addColumns([column]);
      } catch (err) {
        if (!(err instanceof Error && err.message.includes('already exists'))) {
          throw err;
        }
      }
    }

    const rowsNeedingBackfill = await queryWhereToArray<Repo>(table, 'starred_at_ts = 0 OR updated_at_ts = 0');

    if (rowsNeedingBackfill.length > 0) {
      process.stderr.write(`Migrating starepo schema v2 (${rowsNeedingBackfill.length} rows)...\n`);
      const rows = normalizeRepos(rowsNeedingBackfill).map((row) => repoRecordToRow({
        ...row,
        starred_at_ts: row.starred_at_ts && row.starred_at_ts > 0 ? row.starred_at_ts : toEpochMillis(row.starred_at),
        updated_at_ts: row.updated_at_ts && row.updated_at_ts > 0 ? row.updated_at_ts : toEpochMillis(row.updated_at),
      }, 2));
      await batchMergeInsert(table, rows);
      process.stderr.write('Schema v2 migration complete.\n');
    }

    version = 2;
    setMeta('schema_version', '2');
  }

  if (version < 3) {
    try {
      await table.addColumns([{ name: 'topics_text', valueSql: "''" }]);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('already exists'))) {
        throw err;
      }
    }

    const rowsNeedingBackfill = await queryWhereToArray<Repo>(table, "topics_text = '' AND topics != '[]'");

    if (rowsNeedingBackfill.length > 0) {
      process.stderr.write(`Migrating starepo schema v3 (${rowsNeedingBackfill.length} rows)...\n`);
      const rows = normalizeRepos(rowsNeedingBackfill).map((row) => repoRecordToRow({
        ...row,
        topics_text: row.topics_text?.trim() ? row.topics_text : topicsTextFromSerialized(row.topics),
      }, 3));
      await batchMergeInsert(table, rows);
      process.stderr.write('Schema v3 migration complete.\n');
    }

    version = 3;
    setMeta('schema_version', '3');
  }

  if (version < 4) {
    try {
      await table.addColumns([{ name: 'has_embedding', valueSql: 'cast(false as boolean)' }]);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('already exists'))) {
        throw err;
      }
    }

    // v4 adds the boolean column with a default false value, so the initial
    // backfill query intentionally scans all existing rows once and flips only
    // the rows whose stored vectors are non-zero.
    const rowsNeedingBackfill = await queryWhereToArray<Repo>(table, 'has_embedding IS FALSE');

    if (rowsNeedingBackfill.length > 0) {
      process.stderr.write(`Migrating starepo schema v4 (${rowsNeedingBackfill.length} rows)...\n`);
      const rows = normalizeRepos(rowsNeedingBackfill).map((row) => repoRecordToRow({
        ...row,
        has_embedding: hasNonZeroVector(row.vector),
      }, 4));
      await batchMergeInsert(table, rows);
      process.stderr.write('Schema v4 migration complete.\n');
    }

    version = 4;
    setMeta('schema_version', '4');
  }

  if (version < 5) {
    try {
      await table.addColumns([{ name: 'topics_key', valueSql: "''" }]);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('already exists'))) {
        throw err;
      }
    }

    const rowsNeedingBackfill = await queryWhereToArray<Repo>(table, "topics_key = '' AND topics != '[]'");

    if (rowsNeedingBackfill.length > 0) {
      process.stderr.write(`Migrating starepo schema v5 (${rowsNeedingBackfill.length} rows)...\n`);
      const rows = normalizeRepos(rowsNeedingBackfill).map((row) => repoRecordToRow({
        ...row,
        topics_key: row.topics_key?.trim() ? row.topics_key : topicsKeyFromSerialized(row.topics),
      }));
      await batchMergeInsert(table, rows);
      process.stderr.write('Schema v5 migration complete.\n');
    }

    version = 5;
    setMeta('schema_version', '5');
  }

  if (version < CURRENT_SCHEMA_VERSION) {
    setMeta('schema_version', String(CURRENT_SCHEMA_VERSION));
  }

  if (version !== storedVersion) {
    // Compact deleted rows left by mergeInsert-based backfills
    await table.optimize({ cleanupOlderThan: new Date() });
  }

  _schemaReady = true;
}

export async function getTable(): Promise<lancedb.Table> {
  if (_table) {
    await ensureSchema(_table);
    return _table;
  }

  const db = await getDB();
  const names = await db.tableNames();

  if (!names.includes(TABLE_NAME)) {
    const schema = new Schema([
      new Field('id', new Int32()),
      new Field('full_name', new Utf8()),
      new Field('name', new Utf8()),
      new Field('description', new Utf8()),
      new Field('html_url', new Utf8()),
      new Field('homepage', new Utf8()),
      new Field('language', new Utf8()),
      new Field('topics', new Utf8()),
      new Field('topics_text', new Utf8()),
      new Field('topics_key', new Utf8()),
      new Field('stars_count', new Int32()),
      new Field('forks_count', new Int32()),
      new Field('starred_at', new Utf8()),
      new Field('updated_at', new Utf8()),
      new Field('starred_at_ts', new Int64()),
      new Field('updated_at_ts', new Int64()),
      new Field('has_embedding', new Bool()),
      new Field('vector', new FixedSizeList(EMBEDDING_DIM, new Field('item', new Float32()))),
    ]);
    _table = await db.createEmptyTable(TABLE_NAME, schema, { existOk: true });
    setMeta('schema_version', String(CURRENT_SCHEMA_VERSION));
  } else {
    _table = await db.openTable(TABLE_NAME);
  }

  await ensureSchema(_table);
  return _table;
}

function toRow(r: RepoInput): Record<string, unknown> {
  if (r.vector) validateEmbeddingVector(r.vector, `Embedding vector for ${r.full_name}`);

  return {
    id: r.id,
    full_name: r.full_name,
    name: r.name,
    description: r.description,
    html_url: r.html_url,
    homepage: r.homepage,
    language: r.language,
    topics: JSON.stringify(r.topics),
    topics_text: toTopicsText(r.topics),
    topics_key: toTopicsKey(r.topics),
    stars_count: r.stars_count,
    forks_count: r.forks_count,
    starred_at: r.starred_at,
    updated_at: r.updated_at,
    starred_at_ts: toEpochMillis(r.starred_at),
    updated_at_ts: toEpochMillis(r.updated_at),
    has_embedding: hasNonZeroVector(r.vector),
    vector: r.vector ?? new Float32Array(EMBEDDING_DIM),
  };
}

async function getExistingVectors(fullNames: string[]): Promise<Map<string, Float32Array>> {
  if (fullNames.length === 0) return new Map();
  const table = await getTable();
  const vectors = new Map<string, Float32Array>();

  const chunkSize = 200;
  for (let i = 0; i < fullNames.length; i += chunkSize) {
    const chunk = fullNames.slice(i, i + chunkSize);
    const where = buildFullNameWhereClause(chunk);
    if (!where) continue;

    const existing = await querySelectToArray<Pick<Repo, 'full_name' | 'vector'>>(
      table, ['full_name', 'vector'], where,
    );

    for (const repo of existing) {
      if (!repo.vector) continue;
      const vector = Float32Array.from(repo.vector as ArrayLike<number>);
      if (vector.every(v => v === 0)) continue;
      vectors.set(repo.full_name, vector);
    }
  }

  return vectors;
}

// Metadata columns compared to decide whether a synced repo needs a rewrite;
// vector state is intentionally excluded (it changes only via embed commands).
const UPSERT_COMPARE_COLUMNS = [
  'full_name', 'name', 'description', 'html_url', 'homepage', 'language',
  'topics', 'stars_count', 'forks_count', 'starred_at', 'updated_at',
] as const;

interface RepoMetadataSnapshot {
  full_name: string;
  name: string;
  description: string;
  html_url: string;
  homepage: string;
  language: string;
  topics: string;
  stars_count: number;
  forks_count: number;
  starred_at: string;
  updated_at: string;
}

function repoMetadataDiffers(incoming: RepoInput, existing: RepoMetadataSnapshot): boolean {
  return (
    incoming.name !== existing.name ||
    incoming.description !== existing.description ||
    incoming.html_url !== existing.html_url ||
    incoming.homepage !== existing.homepage ||
    incoming.language !== existing.language ||
    incoming.stars_count !== existing.stars_count ||
    incoming.forks_count !== existing.forks_count ||
    incoming.starred_at !== existing.starred_at ||
    incoming.updated_at !== existing.updated_at ||
    JSON.stringify(incoming.topics) !== existing.topics
  );
}

function repoEmbeddingTextDiffers(incoming: RepoInput, existing: RepoMetadataSnapshot): boolean {
  return (
    incoming.name !== existing.name ||
    incoming.description !== existing.description ||
    incoming.language !== existing.language ||
    JSON.stringify(incoming.topics) !== existing.topics
  );
}

async function getMetadataSnapshots(fullNames: string[]): Promise<Map<string, RepoMetadataSnapshot>> {
  const snapshots = new Map<string, RepoMetadataSnapshot>();
  if (fullNames.length === 0) return snapshots;

  const table = await getTable();
  const chunkSize = 200;
  for (let i = 0; i < fullNames.length; i += chunkSize) {
    const chunk = fullNames.slice(i, i + chunkSize);
    const where = buildFullNameWhereClause(chunk);
    if (!where) continue;
    const rows = await querySelectToArray<RepoMetadataSnapshot>(table, [...UPSERT_COMPARE_COLUMNS], where);
    for (const row of rows) snapshots.set(row.full_name, row);
  }
  return snapshots;
}

export async function upsertRepos(repos: RepoInput[]): Promise<number> {
  if (repos.length === 0) return 0;
  const table = await getTable();
  const wasEmpty = await table.countRows() === 0;

  // Only rewrite rows whose GitHub metadata actually changed. Unchanged rows
  // keep their stored vectors untouched and skip a whole-table merge rewrite,
  // so a full sync over identical data writes nothing.
  const snapshots = await getMetadataSnapshots(repos.map((repo) => repo.full_name));
  const changed = repos.filter((repo) => {
    const existing = snapshots.get(repo.full_name);
    return !existing || repoMetadataDiffers(repo, existing);
  });

  // Preserve stored embeddings only when semantic fields (name, description,
  // language, topics) did not change; otherwise invalidate so sync/embed
  // regenerates vectors for the updated text.
  let invalidatedExisting = false;
  const reposPreservingVector: string[] = [];
  for (const repo of changed) {
    if (repo.vector !== undefined) continue;
    const existing = snapshots.get(repo.full_name);
    if (!existing) continue;
    if (repoEmbeddingTextDiffers(repo, existing)) {
      invalidatedExisting = true;
    } else {
      reposPreservingVector.push(repo.full_name);
    }
  }
  const existingVectors = wasEmpty ? new Map<string, Float32Array>() : await getExistingVectors(reposPreservingVector);
  const rows = changed.map((repo) => {
    const vector = repo.vector ?? existingVectors.get(repo.full_name);
    return toRow({
      ...repo,
      vector,
    });
  });

  if (rows.length > 0) {
    await mergeInsert(table, 'full_name', rows);
  }

  if (rows.some((row) => row.has_embedding === true)) {
    setHasEmbeddings(true);
  } else if (wasEmpty) {
    setHasEmbeddings(false);
  } else if (invalidatedExisting) {
    const total = await table.countRows();
    const missing = await countReposWithoutEmbedding();
    setHasEmbeddings(missing < total);
  }

  return rows.length;
}

export async function updateEmbedding(fullName: string, vector: number[] | Float32Array): Promise<void> {
  validateEmbeddingVector(vector, `Embedding vector for ${fullName}`);
  const table = await getTable();
  const escaped = escapeSqlString(fullName);
  // `updateRows` builds SQL values, which accept plain arrays only.
  const values = Array.isArray(vector) ? vector : Array.from(vector);
  await updateRows(table, { vector: values, has_embedding: true }, `full_name = '${escaped}'`);
  setHasEmbeddings(true);
}

export async function updateEmbeddingsBatch(
  entries: Array<{ fullName: string; vector: number[] | Float32Array }>,
): Promise<void> {
  if (entries.length === 0) return;
  for (const entry of entries) {
    validateEmbeddingVector(entry.vector, `Embedding vector for ${entry.fullName}`);
  }

  const table = await getTable();
  const vectorMap = new Map(entries.map((entry) => [entry.fullName, entry.vector]));
  const chunkSize = 200;

  for (let i = 0; i < entries.length; i += chunkSize) {
    const chunkNames = entries.slice(i, i + chunkSize).map((entry) => entry.fullName);
    const where = buildFullNameWhereClause(chunkNames);
    if (!where) continue;

    const existing = normalizeRepos(await querySelectToArray<Repo>(table, [...SEARCH_RESULT_COLUMNS], where));
    const rows = existing
      .filter((repo) => vectorMap.has(repo.full_name))
      .map((repo) => repoRecordToRow({
        ...repo,
        has_embedding: true,
        vector: vectorMap.get(repo.full_name)!,
      }));

    if (rows.length === 0) continue;

    await mergeInsert(table, 'full_name', rows);
  }

  setHasEmbeddings(true);
}

export async function searchVector(
  vector: number[],
  limit = 20,
  filters: RepoQueryFilters & { maxDistance?: number } = {},
): Promise<Repo[]> {
  const table = await getTable();
  // Rows without a generated embedding hold an all-zero placeholder vector;
  // exclude them so partial-coverage databases never return placeholder hits.
  const conditions = ['has_embedding IS TRUE'];
  const filterWhere = buildRepoWhereClause(filters);
  if (filterWhere) conditions.push(filterWhere);
  const results = await vectorSearchQuery(
    table, vector, [...SEARCH_RESULT_COLUMNS, '_distance'], conditions.join(' AND '), limit,
  ) as Array<Repo & { _distance?: number }>;
  const filtered = filters.maxDistance !== undefined
    ? results.filter((row) => row._distance === undefined || row._distance <= filters.maxDistance!)
    : results;
  return normalizeRepos(filtered);
}

export async function searchFTS(query: string, limit = 20, filters: RepoQueryFilters = {}): Promise<Repo[]> {
  const table = await getTable();
  await ensureFTSIndex(table);
  try {
    const where = buildRepoWhereClause(filters);
    const results = await ftsSearchQuery(table, query, [...SEARCH_RESULT_COLUMNS, '_score'], where, limit);
    return normalizeRepos(results);
  } catch (err) {
    if (!_ftsFallbackWarned) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`FTS search unavailable (${reason}); falling back to filter scan.\n`);
      _ftsFallbackWarned = true;
    }
    const pattern = query.toLowerCase();
    const where = buildRepoWhereClause(filters);
    let fallbackQuery = table.query().select([...SEARCH_RESULT_COLUMNS]);
    if (where) fallbackQuery = fallbackQuery.where(where);
    const results = normalizeRepos(await queryToArray<Repo>(fallbackQuery));
    return results
      .filter((repo) => matchesRepoFilters(repo, filters))
      .filter(r =>
        r.name.toLowerCase().includes(pattern) ||
        r.full_name.toLowerCase().includes(pattern) ||
        r.description.toLowerCase().includes(pattern) ||
        r.topics.toLowerCase().includes(pattern) ||
        r.language.toLowerCase().includes(pattern)
      )
      .slice(0, limit);
  }
}

export async function listRepos(options: {
  language?: string;
  topic?: string;
  starredAfter?: string;
  starredBefore?: string;
  limit?: number;
} = {}): Promise<Repo[]> {
  const { language, topic, starredAfter, starredBefore, limit } = options;
  const table = await getTable();

  let q = table.query().select([...SEARCH_RESULT_COLUMNS]);
  const where = buildRepoWhereClause({ language, topic, starredAfter, starredBefore });
  if (where) q = q.where(where);
  if (limit !== undefined) q = q.limit(limit);
  return normalizeRepos(await queryToArray<Repo>(q));
}

export async function countRepos(filters: RepoQueryFilters = {}): Promise<number> {
  const table = await getTable();
  const where = buildRepoWhereClause(filters);
  return table.countRows(where);
}

export async function deleteReposMissingFromFullNames(fullNames: string[]): Promise<number> {
  const table = await getTable();
  const currentNames = new Set(fullNames);
  const existing = await querySelectToArray<Pick<Repo, 'full_name'>>(table, ['full_name']);
  const staleNames = existing
    .map((repo) => repo.full_name)
    .filter((fullName) => !currentNames.has(fullName));

  if (staleNames.length === 0) return 0;

  const chunkSize = 200;
  for (let i = 0; i < staleNames.length; i += chunkSize) {
    const chunk = staleNames.slice(i, i + chunkSize);
    const where = buildFullNameWhereClause(chunk);
    if (!where) continue;
    await deleteRows(table, where);
  }

  _ftsIndexReady = false;

  const remaining = await table.countRows();
  if (remaining === 0) setHasEmbeddings(false);

  return staleNames.length;
}

export async function getRepoByName(
  fullName: string,
  options: { includeVector?: boolean } = {},
): Promise<Repo | null> {
  const table = await getTable();
  const escaped = escapeSqlString(fullName);
  let q = table.query();
  if (!options.includeVector) q = q.select([...SEARCH_RESULT_COLUMNS]);
  const results = await queryToArray<Repo>(q.where(`full_name = '${escaped}'`).limit(1));
  return results[0] ? normalizeRepo(results[0]) : null;
}

export async function getStats(): Promise<{ count: number; lastSync: string | null }> {
  const table = await getTable();
  const count = await table.countRows();
  return { count, lastSync: getMeta('last_sync') };
}

export async function getReposWithoutEmbedding(): Promise<EmbeddingRepo[]> {
  const table = await getTable();
  return await querySelectToArray<EmbeddingRepo>(
    table, ['full_name', 'name', 'description', 'topics', 'language'], 'has_embedding IS FALSE',
  );
}

export async function countReposWithoutEmbedding(): Promise<number> {
  const table = await getTable();
  return table.countRows('has_embedding IS FALSE');
}

export async function getReposForEmbedding(): Promise<EmbeddingRepo[]> {
  const table = await getTable();
  return await querySelectToArray<EmbeddingRepo>(
    table, ['full_name', 'name', 'description', 'topics', 'language'],
  );
}

export async function hasAnyEmbeddings(totalCount?: number): Promise<boolean> {
  const count = totalCount ?? await (await getTable()).countRows();
  if (count === 0) {
    if (_hasEmbeddings === false) return false;
    setHasEmbeddings(false);
    return false;
  }

  if (_hasEmbeddings !== null) return _hasEmbeddings;

  const cached = getMeta('has_embeddings');
  if (cached === 'true' || cached === 'false') {
    _hasEmbeddings = cached === 'true';
    return _hasEmbeddings;
  }

  const withoutEmbeddingCount = await countReposWithoutEmbedding();
  const hasEmbeddings = withoutEmbeddingCount < count;
  setHasEmbeddings(hasEmbeddings);
  return hasEmbeddings;
}
