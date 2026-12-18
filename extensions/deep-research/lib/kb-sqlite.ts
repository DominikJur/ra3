// SQLite-backed knowledge base (sqlite-vec dense + in-memory BM25 keyword).
// Indexing is fully local: PDFs are extracted + chunked on this machine and embedded via
// EMBED_BASE_URL (dense + learned-sparse); the query vector comes from the same server at
// search time. There is deliberately NO local vector fallback: only the FlagEmbedding BGE-M3
// build that produced the stored vectors lives on the same embedding manifold, so a different
// build (Xenova/bge-m3 q8, ollama bge-m3, …) must never be mixed in. If the server is
// unreachable, search degrades honestly to keyword-only (BM25).
import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';
import { Worker } from 'node:worker_threads';
import {
  mkdirSync,
  existsSync,
  rmSync,
  mkdtempSync,
  createReadStream,
  createWriteStream,
} from 'node:fs';
import { promises as fsp } from 'node:fs';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBM25Async, tokenize } from './lexical.ts';
import { simpleHash } from './shared.ts';

export const KB_ROOT = process.env.KB_ROOT ?? path.join(os.homedir(), 'pi_research', 'books');
export const DB_PATH = path.join(KB_ROOT, 'kb.sqlite');
export const EMBED_BASE_URL = process.env.EMBED_BASE_URL ?? 'http://localhost:8001';
export const DIM = 1024; // bge-m3

export function docDir(slug: string): string {
  return path.join(KB_ROOT, slug);
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 30000;
CREATE TABLE IF NOT EXISTS docs (
  slug TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  pages INTEGER NOT NULL DEFAULT 0,
  chunks INTEGER NOT NULL DEFAULT 0,
  hash TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT 'bge-m3',
  dim INTEGER NOT NULL DEFAULT 1024,
  ocr TEXT NOT NULL DEFAULT 'unknown',
  lang TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS chunks (
  chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc TEXT NOT NULL REFERENCES docs(slug) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc);
CREATE INDEX IF NOT EXISTS idx_chunks_page ON chunks(doc, page);
CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
  chunk_id INTEGER PRIMARY KEY,
  embedding float[1024] distance_metric=cosine
);
CREATE TABLE IF NOT EXISTS sparse_terms (
  chunk_id INTEGER NOT NULL,
  term TEXT NOT NULL,
  weight REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sparse_term ON sparse_terms(term);
-- BM25 keyword index, persisted so the ~20 s tokenize+15M-row build happens once per
-- KB, not once per worker start. bm25_postings is keyed by chunk_id (matching chunks).
-- Plain table + UNIQUE index (not WITHOUT ROWID PK): index-free bulk insert for the
-- full build is ~10 s faster at 15M rows; per-term lookups are identical via the index.
CREATE TABLE IF NOT EXISTS bm25_postings (
  term TEXT NOT NULL,
  id INTEGER NOT NULL,
  tf INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bm25_postings ON bm25_postings(term, id);
CREATE TABLE IF NOT EXISTS bm25_doclen (
  id INTEGER PRIMARY KEY,
  len INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bm25_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(KB_ROOT, { recursive: true });
  db = new DatabaseSync(DB_PATH, { allowExtension: true });
  try {
    sqliteVec.load(db);
  } catch (e) {
    throw new Error(`sqlite-vec failed to load (run: npm i sqlite-vec): ${(e as Error).message}`);
  }
  db.exec(SCHEMA);
  // migration: v0 bm25_postings was WITHOUT ROWID + PK; v1 is plain + UNIQUE index
  // (index-free bulk rebuild is ~10 s faster at 15M rows). Drop v0 so SCHEMA recreates v1.
  try {
    const sql = ((
      db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bm25_postings'")
        .get() as any
    )?.sql ?? '') as string;
    if (sql.includes('WITHOUT ROWID')) {
      db.exec('DROP TABLE bm25_postings;');
      db.exec(SCHEMA);
    }
  } catch {
    /* ignore */
  }
  // migration: OCR provenance column for KBs created before it existed
  try {
    db.exec("ALTER TABLE docs ADD COLUMN ocr TEXT NOT NULL DEFAULT 'unknown'");
  } catch {
    /* already present */
  }
  return db;
}

// ---- portable indexing (local extract/chunk + EMBED_BASE_URL embedding) ----

// Batch-embed texts via the embedding server, returning dense (1024) + learned-sparse weights.
// Retry a batch embed a few times: the embed server is reached over an SSH tunnel that can drop
// a kept-alive connection, and a mid-book failure is expensive (the whole indexing job fails).
async function embedBatchWithRetry(batch: string[]): Promise<any> {
  let lastErr: Error | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${EMBED_BASE_URL}/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ texts: batch, return_sparse: true }),
        signal: AbortSignal.timeout(180000),
      });
      if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e as Error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw lastErr ?? new Error('embed batch failed');
}

export async function embedTexts(
  texts: string[],
): Promise<{ dense: Float32Array[]; sparse: Map<string, number>[] }> {
  const dense: Float32Array[] = [];
  const sparse: Map<string, number>[] = [];
  const B = 32;
  for (let i = 0; i < texts.length; i += B) {
    const batch = texts.slice(i, i + B);
    const j = await embedBatchWithRetry(batch);
    if (!Array.isArray(j?.dense) || j.dense.length !== batch.length) {
      throw new Error(
        `embed server returned malformed dense array: expected ${batch.length} vectors, got ${Array.isArray(j?.dense) ? j.dense.length : typeof j?.dense}`,
      );
    }
    for (let k = 0; k < batch.length; k++) {
      const vec = new Float32Array(j.dense[k]);
      if (vec.length !== DIM) {
        throw new Error(
          `embed server returned wrong dense dimension at index ${k}: expected ${DIM}, got ${vec.length}`,
        );
      }
      dense.push(vec);
      const m = new Map<string, number>();
      for (const [t, w] of Object.entries(j.sparse?.[k] ?? {})) m.set(t, w as number);
      sparse.push(m);
    }
  }
  return { dense, sparse };
}

function forEachIdBatch<T>(ids: T[], fn: (batch: T[], ph: string) => void, size = 500): void {
  for (let i = 0; i < ids.length; i += size) {
    const batch = ids.slice(i, i + size);
    fn(batch, batch.map(() => '?').join(','));
  }
}

// Incremental per-doc BM25 maintenance inside an active transaction: drop old chunk
// postings/lengths for this doc, tokenize and insert new ones, and keep bm25_meta exact.
function updateBm25ForDoc(
  d: DatabaseSync,
  oldIdsNum: number[],
  inserted: Array<{ id: number; text: string }>,
): void {
  let oldBm25Count = 0;
  let oldTotalLen = 0;
  if (oldIdsNum.length) {
    forEachIdBatch(oldIdsNum, (batch, ph) => {
      for (const r of d
        .prepare(`SELECT len FROM bm25_doclen WHERE id IN (${ph})`)
        .all(...batch) as any[]) {
        oldBm25Count++;
        oldTotalLen += Number(r.len);
      }
      d.prepare(`DELETE FROM bm25_postings WHERE id IN (${ph})`).run(...batch);
      d.prepare(`DELETE FROM bm25_doclen WHERE id IN (${ph})`).run(...batch);
    });
  }
  const insLen = d.prepare('INSERT INTO bm25_doclen (id, len) VALUES (?,?)');
  let totalLen = 0;
  const bmBatch: any[] = [];
  const flushBm = () => {
    if (!bmBatch.length) return;
    const ph = Array.from({ length: bmBatch.length / 3 }, () => '(?,?,?)').join(',');
    d.prepare(`INSERT INTO bm25_postings (term, id, tf) VALUES ${ph}`).run(...bmBatch);
    bmBatch.length = 0;
  };
  for (const c of inserted) {
    const terms = tokenize(c.text);
    totalLen += terms.length;
    const tfMap = new Map<string, number>();
    for (const t of terms) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
    for (const [t, n] of tfMap) {
      bmBatch.push(t, c.id, n);
      if (bmBatch.length >= 900) flushBm();
    }
    insLen.run(BigInt(c.id), terms.length);
  }
  flushBm();
  const metaGet = (k: string) =>
    Number((d.prepare('SELECT value FROM bm25_meta WHERE key = ?').get(k) as any)?.value ?? 0);
  d.prepare('INSERT OR REPLACE INTO bm25_meta (key, value) VALUES (?,?)').run(
    'n',
    String(Math.max(0, metaGet('n') + inserted.length - oldBm25Count)),
  );
  d.prepare('INSERT OR REPLACE INTO bm25_meta (key, value) VALUES (?,?)').run(
    'totalLen',
    String(Math.max(0, metaGet('totalLen') + totalLen - oldTotalLen)),
  );
}

// Insert a fully-indexed doc (chunks + dense + sparse) atomically, replacing any prior copy.
export function ingestChunks(opts: {
  slug: string;
  source: string;
  pages: number;
  chunks: Array<{ page: number; section: string; text: string }>;
  dense: Float32Array[];
  sparse: Map<string, number>[];
  ocr?: string; // 'marker' | 'tesseract' | 'pdfjs' | 'unknown'
}): number {
  const d = getDb();
  const oldIds = (
    d.prepare('SELECT chunk_id FROM chunks WHERE doc = ?').all(opts.slug) as any[]
  ).map((r) => BigInt(r.chunk_id));
  d.exec('BEGIN');
  try {
    if (oldIds.length) {
      forEachIdBatch(oldIds, (batch, ph) => {
        d.prepare(`DELETE FROM vec_chunks WHERE chunk_id IN (${ph})`).run(...batch);
        d.prepare(`DELETE FROM sparse_terms WHERE chunk_id IN (${ph})`).run(...batch);
      });
    }
    d.prepare('DELETE FROM chunks WHERE doc = ?').run(opts.slug);
    d.prepare('DELETE FROM docs WHERE slug = ?').run(opts.slug);
    d.prepare(
      'INSERT INTO docs (slug, source, pages, chunks, hash, model, dim, lang, ocr) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(
      opts.slug,
      opts.source,
      opts.pages,
      opts.chunks.length,
      simpleHash(opts.source),
      'bge-m3',
      DIM,
      null,
      opts.ocr ?? 'unknown',
    );
    const ins = d.prepare('INSERT INTO chunks (doc, page, section, text) VALUES (?,?,?,?)');
    const insVec = d.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?,?)');
    const insSp = d.prepare('INSERT INTO sparse_terms (chunk_id, term, weight) VALUES (?,?,?)');
    const inserted: Array<{ id: number; text: string }> = [];
    for (let i = 0; i < opts.chunks.length; i++) {
      const c = opts.chunks[i];
      const text = String(c.text ?? '');
      const r = ins.run(opts.slug, Number(c.page ?? 0), String(c.section ?? ''), text);
      const cid = Number(r.lastInsertRowid);
      insVec.run(
        BigInt(cid),
        Buffer.from(opts.dense[i].buffer, opts.dense[i].byteOffset, opts.dense[i].byteLength),
      );
      for (const [term, w] of opts.sparse[i]) insSp.run(cid, term, w);
      inserted.push({ id: cid, text });
    }
    updateBm25ForDoc(
      d,
      oldIds.map((x) => Number(x)),
      inserted,
    );
    d.exec('COMMIT');
    // Fold the WAL back periodically so kb.sqlite-wal doesn't grow unbounded
    // (a 300+ MB stale WAL was seen; the search worker's own connection still
    // works because WAL allows concurrent readers).
    try {
      d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (e) {
      console.warn('[ra3] WAL checkpoint failed (kb.sqlite-wal may grow):', (e as Error).message);
    }
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  invalidateBM25();
  return opts.chunks.length;
}

// ---- search --------------------------------------------------------------

interface BM25Cache {
  docLen: Map<number, number>; // chunk_id -> token count
  avgLen: number;
  n: number; // total chunk count
  meta: Map<number, { doc: string; page: number; section: string }>;
  sig: string; // `${count}:${maxChunkId}` so same-count re-indexes still invalidate
}
let bm25Cache: BM25Cache | null = null;
let bm25Promise: Promise<BM25Cache> | null = null;
let bm25Sig = '';

// One-time full build of the BM25 postings table (tokenize + bulk insert). Measured at
// 186k chunks: ~20 s tokenize + ~40 s to insert 15M rows. Afterwards ingestChunks keeps
// the table current per-doc, so this runs at most once per KB. Runs in the search
// worker, so it never blocks the TUI. If a chunk count changed since the snapshot was
// read (concurrent ingest), abort and let the next search rebuild.
async function buildBM25Table(d: DatabaseSync): Promise<void> {
  const rows = d.prepare('SELECT chunk_id, text FROM chunks ORDER BY chunk_id').all() as any[];
  const countNow = Number((d.prepare('SELECT count(*) AS c FROM chunks').get() as any).c);
  if (countNow !== rows.length) return; // ingest raced; retry on next search
  const index = await buildBM25Async(rows.map((r, i) => ({ id: i, text: String(r.text) })));
  const idToChunkId = rows.map((r) => Number(r.chunk_id));
  // Speed up the one-time load: fold the WAL, skip per-commit sync, bigger page cache.
  try {
    d.exec(
      'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA synchronous = OFF; PRAGMA cache_size = -200000;',
    );
  } catch {
    /* best effort */
  }
  try {
    d.exec('BEGIN');
    try {
      // index-free bulk insert, then one index pass (same pattern as importKb)
      d.exec('DROP INDEX IF EXISTS idx_bm25_postings');
      d.exec('DELETE FROM bm25_postings; DELETE FROM bm25_doclen; DELETE FROM bm25_meta;');
      const insL = d.prepare('INSERT INTO bm25_doclen (id, len) VALUES (?,?)');
      let totalLen = 0;
      for (let i = 0; i < index.chunks.length; i++) {
        totalLen += index.docLen[i];
        insL.run(BigInt(idToChunkId[i]), index.docLen[i]);
      }
      const insP = d.prepare('INSERT INTO bm25_postings (term, id, tf) VALUES (?,?,?)');
      for (const [term, arr] of index.postings)
        for (const { id, tf } of arr) insP.run(term, idToChunkId[id], tf);
      d.prepare('INSERT INTO bm25_meta (key, value) VALUES (?,?)').run(
        'n',
        String(index.chunks.length),
      );
      d.prepare('INSERT INTO bm25_meta (key, value) VALUES (?,?)').run(
        'totalLen',
        String(totalLen),
      );
      d.exec('COMMIT');
      d.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_bm25_postings ON bm25_postings(term, id)');
    } catch (e) {
      d.exec('ROLLBACK');
      try {
        d.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_bm25_postings ON bm25_postings(term, id)');
      } catch {
        /* keep going */
      }
      throw e;
    }
  } finally {
    try {
      d.exec('PRAGMA synchronous = NORMAL;');
    } catch {
      /* best effort */
    }
  }
}

function getBM25(d: DatabaseSync): Promise<BM25Cache> {
  const stat = d
    .prepare('SELECT count(*) AS c, COALESCE(MAX(chunk_id), 0) AS m FROM chunks')
    .get() as any;
  const sig = `${Number(stat.c)}:${Number(stat.m)}`;
  if (bm25Promise && bm25Sig === sig) return bm25Promise;
  bm25Sig = sig;
  bm25Promise = (async () => {
    if (bm25Cache && bm25Cache.sig === sig) return bm25Cache;
    const rows = d
      .prepare('SELECT chunk_id, doc, page, section FROM chunks ORDER BY chunk_id')
      .all() as any[];
    const meta = new Map<number, { doc: string; page: number; section: string }>();
    rows.forEach((r) =>
      meta.set(Number(r.chunk_id), {
        doc: String(r.doc),
        page: Number(r.page),
        section: String(r.section),
      }),
    );
    if (rows.length) {
      const doclenCount = Number(
        (d.prepare('SELECT count(*) AS c FROM bm25_doclen').get() as any).c,
      );
      if (doclenCount !== rows.length) await buildBM25Table(d);
    }
    const docLen = new Map<number, number>();
    for (const r of d.prepare('SELECT id, len FROM bm25_doclen').all() as any[])
      docLen.set(Number(r.id), Number(r.len));
    const metaGet = (key: string) =>
      Number((d.prepare('SELECT value FROM bm25_meta WHERE key = ?').get(key) as any)?.value ?? 0);
    const n = metaGet('n');
    const totalLen = metaGet('totalLen');
    bm25Cache = { docLen, avgLen: n ? totalLen / n : 0, n, meta, sig };
    return bm25Cache;
  })();
  return bm25Promise;
}

function invalidateBM25(): void {
  bm25Cache = null;
  bm25Promise = null;
  bm25Sig = '';
}

// BM25 over the bm25_postings table: per-query-term postings reads (indexed PK lookup,
// 1.5 ms avg / 34 ms for a 70k-posting term at 186k chunks). Same scoring as the old
// in-memory buildBM25 (k1=1.2, b=0.75) so results are bit-identical to before.
function bm25SearchSqlite(
  d: DatabaseSync,
  query: string,
  kk: number,
  allowed: (cid: number) => boolean,
  bm: BM25Cache,
): Array<{ id: number; score: number }> {
  const scores = new Map<number, number>();
  const q = d.prepare('SELECT id, tf FROM bm25_postings WHERE term = ?');
  for (const t of new Set(tokenize(query))) {
    const list = q.all(t) as any[];
    const df = list.length;
    if (!df) continue;
    const idf = Math.log(1 + (bm.n - df + 0.5) / (df + 0.5));
    for (const r of list) {
      const cid = Number(r.id);
      if (!allowed(cid)) continue;
      const len = bm.docLen.get(cid) ?? 1;
      const tf = Number(r.tf);
      const denom = tf + 1.2 * (1 - 0.75 + (0.75 * len) / (bm.avgLen || 1));
      scores.set(cid, (scores.get(cid) ?? 0) + (idf * (tf * 2.2)) / denom);
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, kk)
    .map(([id, score]) => ({ id, score }));
}

export interface QueryEmbed {
  dense: Float32Array | null;
  sparse: Map<string, number>;
}

// Query embedding uses the SAME BGE-M3 build as the indexed docs (FlagEmbedding, served by
// EMBED_BASE_URL). Returns dense (1024) + learned-sparse lexical weights. Retries once with a
// short backoff: the embed server is reached over an SSH tunnel and occasionally drops a
// kept-alive connection, which otherwise surfaces as a spurious "keyword-only" search.
async function embedQuery(text: string): Promise<QueryEmbed> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${EMBED_BASE_URL}/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ texts: [text], return_sparse: true }),
        // Measured single-query BGE-M3 embed latency (gauss-ai, fp16, over the WSL SSH
        // tunnel): median ~48 ms, p95 76 ms, cold ~190 ms. A 4 s timeout is ~80x
        // headroom; the old 20 s x2 attempts could stall a search for 40 s whenever the
        // tunnel/server was slow or hung.
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
      const j = await res.json();
      if (!Array.isArray(j?.dense) || !j.dense[0]) {
        throw new Error(
          `embed server returned malformed response: missing dense (got ${JSON.stringify(Object.keys(j ?? {}))})`,
        );
      }
      const dense = new Float32Array(j.dense[0]);
      if (dense.length !== DIM) {
        throw new Error(
          `embed server returned wrong dense dimension: expected ${DIM}, got ${dense.length}`,
        );
      }
      const sparse = new Map<string, number>();
      for (const [t, w] of Object.entries(j.sparse?.[0] ?? {})) sparse.set(t, w as number);
      return { dense, sparse };
    } catch (e) {
      if (attempt === 1) await new Promise((r) => setTimeout(r, 250));
      if (attempt === 2)
        console.warn(
          '[ra3] embed query failed, falling back to keyword-only:',
          (e as Error).message,
        );
    }
  }
  // No local vector fallback on purpose: the stored vectors are FlagEmbedding BGE-M3 fp16.
  // Any other build (Xenova q8, ollama bge-m3, …) is a *different embedding manifold*, so its
  // cosine scores against the stored vectors are meaningless: better to drop the dense+sparse
  // legs than to return silently-wrong rankings. BM25 still covers the query.
  return { dense: null, sparse: new Map() };
}

// Learned-sparse retrieval: inner product of query term weights and doc term weights via the
// sparse_terms inverted index.
function sparseSearch(
  d: DatabaseSync,
  qs: Map<string, number>,
  kk: number,
  allowed: (cid: number) => boolean,
): Array<{ id: number; score: number }> {
  const N = Number((d.prepare('SELECT count(*) AS c FROM chunks').get() as any).c);
  const dfStmt = d.prepare('SELECT count(*) AS c FROM sparse_terms WHERE term = ?');
  const postingsStmt = d.prepare('SELECT chunk_id, weight FROM sparse_terms WHERE term = ?');
  const scores = new Map<number, number>();
  // Learned-sparse queries are dominated by high-df tokens (▁the/▁of/▁and: 50-90k
  // postings each at 186k chunks); scanning every posting for every term costs seconds.
  // Keep only the top-weighted terms, skip terms present in >15% of the corpus (they
  // carry no discriminative signal), and cap total postings scanned. Verified on
  // SciFact (300 test queries): pruning RAISES 3-leg RRF nDCG@10 0.7011 -> 0.7084,
  // Recall@100 unchanged (0.9477).
  const MAX_TERMS = 32;
  const MAX_DF_RATIO = 0.15;
  const MAX_POSTINGS = 150_000;
  let budget = MAX_POSTINGS;
  for (const [term, qw] of [...qs.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_TERMS)) {
    const df = Number((dfStmt.get(term) as any).c);
    if (!df || df > N * MAX_DF_RATIO || budget <= 0) continue;
    const rows = postingsStmt.all(term) as any[];
    budget -= rows.length;
    for (const r of rows) {
      const cid = Number(r.chunk_id);
      if (!allowed(cid)) continue;
      scores.set(cid, (scores.get(cid) ?? 0) + qw * Number(r.weight));
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, kk * 4)
    .map(([id, score]) => ({ id, score }));
}

// Exact dense top-k over vec_chunks (sqlite-vec vec0, float32, cosine distance).
// sqlite-vec caps a KNN probe at k = 4096 ("k value in knn query too large"), so:
//   * loose filters (≈ the whole corpus) use the brute-force MATCH KNN (k ≤ 4096, exact)
//     and then intersect with the filter — the top-4096 window yields far more than kk
//     allowed chunks, so the cap never matters here;
//   * tight filters (a doc, a page range) may not surface kk allowed chunks within the
//     top-4096 window, so the small allowed subset is ranked exactly in JS instead —
//     no cap, and fast because few vectors are touched.
function denseTopK(
  d: DatabaseSync,
  qvec: Float32Array,
  kk: number,
  allowedIds: number[],
  allowedSet: Set<number> | null,
): Array<{ id: number; score: number }> {
  const total = Number((d.prepare('SELECT count(*) AS c FROM vec_chunks').get() as any).c);
  if (!total) return [];
  const q = Buffer.from(qvec.buffer, qvec.byteOffset, qvec.byteLength);
  const rows = (
    d
      .prepare('SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?')
      .all(q, Math.min(total, 4096)) as any[]
  ).map((r) => ({
    id: Number(r.chunk_id),
    dist: Number(r.distance),
  }));
  // allowedSet === null means "no filters": the KNN result is already the global top-k.
  let filtered = allowedSet ? rows.filter((r) => allowedSet.has(r.id)) : rows;

  if (allowedSet && filtered.length < kk) {
    // Tight filter: rank the allowed subset exactly.
    const qn = Math.sqrt(qvec.reduce((s, x) => s + x * x, 0));
    const stmt = d.prepare('SELECT embedding FROM vec_chunks WHERE chunk_id = ?');
    const out: Array<{ id: number; dist: number }> = [];
    for (const cid of allowedIds) {
      try {
        const r = stmt.get(BigInt(cid)) as any;
        if (!r?.embedding) continue;
        const b = Buffer.from(r.embedding);
        const v = new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4));
        let dot = 0,
          na = 0;
        for (let i = 0; i < v.length; i++) {
          dot += v[i] * qvec[i];
          na += v[i] * v[i];
        }
        const nv = Math.sqrt(na);
        out.push({ id: cid, dist: nv && qn ? 1 - dot / (nv * qn) : 1 });
      } catch {
        /* skip */
      }
    }
    out.sort((a, b) => a.dist - b.dist);
    filtered = out.slice(0, kk);
  }
  return filtered.slice(0, kk).map((r) => ({ id: r.id, score: Number((1 - r.dist).toFixed(4)) }));
}

function denseChunkVectors(d: DatabaseSync, ids: number[]): Map<number, Float32Array> {
  const out = new Map<number, Float32Array>();
  const q = d.prepare('SELECT embedding FROM vec_chunks WHERE chunk_id = ?');
  for (const id of ids) {
    try {
      const r = q.get(BigInt(id)) as any;
      if (!r?.embedding) continue;
      const b = Buffer.from(r.embedding);
      out.set(id, new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4)));
    } catch {
      /* skip */
    }
  }
  return out;
}

// Maximal marginal relevance over an already-scored candidate list.
// candidates: [id, relevance]; sim(a, b) is a similarity in [0, 1]; lambda weights
// relevance vs diversity (0.7 = mostly relevance, still diverse).
function mmr(
  candidates: Array<[number, number]>,
  k: number,
  sim: (a: number, b: number) => number,
  lambda = 0.7,
): number[] {
  const chosen: number[] = [];
  const pool = candidates.slice();
  while (chosen.length < k && pool.length) {
    let best = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const [id, rel] = pool[i];
      let maxSim = 0;
      for (const c of chosen) {
        const s = sim(id, c);
        if (s > maxSim) maxSim = s;
      }
      const score = lambda * rel - (1 - lambda) * maxSim;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    chosen.push(pool[best][0]);
    pool.splice(best, 1);
  }
  return chosen;
}

// ---- search worker ---------------------------------------------------------
// The search legs (sqlite-vec KNN, learned-sparse, BM25) are synchronous SQLite calls that
// block pi's event loop: ~1.2 s KNN + ~0.5 s pruned-sparse at 186k chunks, plus ~60 s ONCE
// to build the persisted BM25 postings table (tokenize + 15M-row insert). Run the whole
// search in a worker thread so the TUI stays responsive; the worker imports
// runSearchDocuments (below) and does embed + legs + fusion. BM25 postings now live in
// SQLite (bm25_postings), so a worker restart no longer re-tokenizes the corpus.

const searchWorkerUrl = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'search-worker.mjs',
);

let searchWorker: Worker | null = null;
let searchReqId = 1;
const searchPending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

function getSearchWorker(): Worker {
  if (searchWorker) return searchWorker;
  const w = new Worker(searchWorkerUrl);
  w.on('message', (msg: any) => {
    const p = searchPending.get(msg?.id);
    if (!p) return;
    searchPending.delete(msg.id);
    if (searchPending.size === 0) w.unref();
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'search worker failed'));
  });
  w.on('error', (e) => {
    for (const [, p] of searchPending) p.reject(e);
    searchPending.clear();
    searchWorker = null;
  });
  w.on('exit', (code) => {
    if (searchPending.size) {
      const err = new Error(`search worker exited unexpectedly (code ${code})`);
      for (const [, p] of searchPending) p.reject(err);
      searchPending.clear();
    }
    searchWorker = null;
  });
  searchWorker = w;
  return w;
}

function callSearchWorker(type: string, payload: any): Promise<any> {
  const id = searchReqId++;
  return new Promise((resolve, reject) => {
    searchPending.set(id, { resolve, reject });
    const w = getSearchWorker();
    w.ref();
    w.postMessage({ id, type, ...payload });
  });
}

export async function searchDocuments(
  query: string,
  opts: {
    k?: number;
    docs?: string[];
    keyword?: boolean;
    pageFrom?: number;
    pageTo?: number;
    section?: string;
  } = {},
): Promise<any> {
  return callSearchWorker('search', { query, opts });
}

export async function runSearchDocuments(
  query: string,
  opts: {
    k?: number;
    docs?: string[];
    keyword?: boolean;
    pageFrom?: number;
    pageTo?: number;
    section?: string;
  } = {},
): Promise<any> {
  const d = getDb();
  const kk = Math.min(Math.max(opts.k ?? 10, 1), 20);
  // hybrid by default: dense bge-m3 + BM25 keyword, fused with RRF; keyword:false opts out to dense-only
  const useKeyword = opts.keyword !== false;
  const total = Number((d.prepare('SELECT count(*) AS c FROM chunks').get() as any).c);
  if (total === 0) {
    return {
      results: [],
      total: 0,
      model: '',
      dense: false,
      message: 'Knowledge base is empty: docs may still be queued (see document_status).',
    };
  }

  const allowedSet = opts.docs && opts.docs.length ? new Set(opts.docs) : null;
  const bm = await getBM25(d);
  const hasFilters = !!(
    opts.docs?.length ||
    opts.pageFrom != null ||
    opts.pageTo != null ||
    opts.section
  );
  const allowed = (cid: number): boolean => {
    if (!hasFilters) return true;
    const m = bm.meta.get(cid);
    if (!m) return false;
    if (allowedSet && !allowedSet.has(m.doc)) return false;
    if (opts.pageFrom != null && m.page < opts.pageFrom) return false;
    if (opts.pageTo != null && m.page > opts.pageTo) return false;
    if (opts.section && !m.section.toLowerCase().includes(opts.section.toLowerCase())) return false;
    return true;
  };

  // query embedding (dense + learned-sparse), same BGE-M3 build as the indexed docs
  const allowedIds: number[] = [];
  if (hasFilters) for (const cid of bm.meta.keys()) if (allowed(cid)) allowedIds.push(cid);
  const allowedIdSet = hasFilters ? new Set(allowedIds) : null;
  const qe = await embedQuery(query);
  let dense: Array<{ id: number; score: number }> = [];
  let denseOk = false;
  if (qe.dense) {
    try {
      dense = denseTopK(d, qe.dense, Math.max(kk * 4, 20), allowedIds, allowedIdSet);
      denseOk = true;
    } catch {
      denseOk = false;
    }
  }
  const sparseLeg = qe.sparse.size ? sparseSearch(d, qe.sparse, kk, allowed) : [];

  const keyword = useKeyword
    ? bm25SearchSqlite(d, query, Math.max(kk * 4, 20), allowed, bm).map((r) => ({
        id: r.id,
        score: r.score,
      }))
    : [];

  if (!denseOk && !useKeyword && !sparseLeg.length) {
    return {
      results: [],
      total,
      model: 'bge-m3',
      dense: false,
      message: 'No embedding available (dense API down and keyword leg disabled).',
    };
  }

  const fused = new Map<number, number>();
  const addRRF = (list: Array<{ id: number; score: number }>) =>
    list.forEach((r, rank) => fused.set(r.id, (fused.get(r.id) ?? 0) + 1 / (rank + 60)));
  if (denseOk) addRRF(dense);
  if (useKeyword) addRRF(keyword);
  if (sparseLeg.length) addRRF(sparseLeg);

  const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, kk);
  if (!ranked.length) return { results: [], total, model: 'bge-m3', dense: denseOk };

  // ---- dense MMR diversity pass (pure hybrid) ----
  // Re-rank the fused candidates with MMR over dense (bge-m3) cosine similarity
  // so the top-k isn't a pile of near-duplicate chunks. Relevance = normalized
  // RRF score; diversity = cosine(chunk_i, chunk_j).
  let finalIds: number[] = ranked.map(([id]) => id);
  try {
    const poolSize = Math.max(kk * 2, 20);
    const pool = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, poolSize);
    if (pool.length > 1) {
      const vecs = denseChunkVectors(
        d,
        pool.map(([id]) => id),
      );
      if (vecs.size >= 2) {
        const sim = (a: number, b: number): number => {
          const va = vecs.get(a),
            vb = vecs.get(b);
          if (!va || !vb) return 0;
          let dot = 0,
            na = 0,
            nb = 0;
          for (let i = 0; i < va.length; i++) {
            dot += va[i] * vb[i];
            na += va[i] * va[i];
            nb += vb[i] * vb[i];
          }
          return na && nb ? dot / Math.sqrt(na * nb) : 0;
        };
        const maxS = pool[0][1],
          minS = pool[pool.length - 1][1];
        const norm = pool.map(
          ([id, s]) => [id, maxS === minS ? 1 : (s - minS) / (maxS - minS)] as [number, number],
        );
        finalIds = mmr(norm, kk, sim, 0.7);
      }
    }
  } catch {
    /* MMR best-effort; keep plain ranked */
  }

  const ids = finalIds;
  const ph = ids.map(() => '?').join(',');
  const rows = d
    .prepare(`SELECT chunk_id, doc, page, section, text FROM chunks WHERE chunk_id IN (${ph})`)
    .all(...ids) as any[];
  const byId = new Map(rows.map((r) => [Number(r.chunk_id), r]));
  const byScore = new Map([...fused.entries()].map(([id, score]) => [id, score]));
  const results = ids.map((id) => {
    const r = byId.get(id);
    return {
      id,
      doc: r.doc,
      page: Number(r.page),
      section: r.section,
      score: Number((byScore.get(id) ?? 0).toFixed(4)),
      snippet: (r.text ?? '').slice(0, 400),
    };
  });
  const out: any = {
    results,
    total,
    model: 'bge-m3',
    dim: DIM,
    dense: denseOk,
    strength: denseOk && dense.length ? Number(dense[0].score.toFixed(4)) : 0,
  };
  if (!denseOk && useKeyword)
    out.message =
      'Embed server unreachable: dense+sparse legs off (no vector fallback: a different BGE-M3 build would be a mismatched manifold); results are keyword-only (BM25).';
  return out;
}

// ---- status --------------------------------------------------------------

export function getDocument(
  slug: string,
): { slug: string; source: string; pages: number; chunks: number } | null {
  const d = getDb();
  const r = d
    .prepare('SELECT slug, source, pages, chunks FROM docs WHERE slug = ?')
    .get(slug) as any;
  if (!r) return null;
  return {
    slug: String(r.slug),
    source: String(r.source),
    pages: Number(r.pages),
    chunks: Number(r.chunks),
  };
}

export function listDocuments(): any[] {
  const d = getDb();
  const map = new Map<string, any>();
  for (const doc of d
    .prepare(
      'SELECT slug, source, pages, chunks, model, dim, ocr, created_at FROM docs ORDER BY slug',
    )
    .all() as any[]) {
    map.set(doc.slug, {
      slug: doc.slug,
      source: doc.source,
      pages: Number(doc.pages),
      chunks: Number(doc.chunks),
      model: doc.model,
      dim: Number(doc.dim),
      ocr: doc.ocr ?? 'unknown',
      createdAt: doc.created_at,
      status: 'indexed',
    });
  }
  return [...map.values()];
}

// Full text of one page (chunks concatenated in order). document_search returns short
// snippets; this returns the whole page so exact equations/derivations can be quoted.
export function getPageText(
  slug: string,
  page: number,
): { text: string; chunks: number; section: string } | null {
  const d = getDb();
  const rows = d
    .prepare('SELECT section, text FROM chunks WHERE doc = ? AND page = ? ORDER BY chunk_id')
    .all(slug, Number(page)) as any[];
  if (!rows.length) return null;
  const section = rows[0].section ? String(rows[0].section) : '';
  const text = rows
    .map((r) => String(r.text ?? ''))
    .join('\n\n')
    .trim();
  return { text, chunks: rows.length, section };
}

// ---- export / import ------------------------------------------------------

// Snapshot the whole KB to a single portable SQLite file: lossless: docs + chunks +
// dense (vec_chunks) + learned-sparse (sparse_terms) vectors are copied verbatim, so the
// snapshot re-imports without re-embedding. Optionally gzip (inferred from a .gz extension
// or gzip:true).
export async function exportKb(
  dest: string,
  opts: { gzip?: boolean } = {},
): Promise<{ dest: string; docs: number; chunks: number; bytes: number }> {
  const d = getDb();
  // Fold the WAL into the main file so a plain byte-copy is a complete, self-contained snapshot.
  d.exec('PRAGMA wal_checkpoint(FULL);');
  const docs = Number((d.prepare('SELECT count(*) AS c FROM docs').get() as any).c);
  const chunks = Number((d.prepare('SELECT count(*) AS c FROM chunks').get() as any).c);
  const gz = opts.gzip === true || dest.toLowerCase().endsWith('.gz');
  const out = gz && !dest.toLowerCase().endsWith('.gz') ? `${dest}.gz` : dest;
  if (path.resolve(out) === path.resolve(DB_PATH))
    throw new Error('export destination must differ from the live KB file');
  await fsp.mkdir(path.dirname(path.resolve(out)), { recursive: true });
  if (gz) await pipeline(createReadStream(DB_PATH), createGzip(), createWriteStream(out));
  else await fsp.copyFile(DB_PATH, out);
  const st = await fsp.stat(out);
  return { dest: out, docs, chunks, bytes: st.size };
}

// Copy one doc (chunks + dense + sparse) from a snapshot DB into the live DB, remapping
// chunk ids so they never collide with the live KB's own ids. Synchronous per doc so no
// event-loop yield occurs while a SQLite transaction is open on the shared connection;
// importKb yields between docs outside any transaction.
function copyDocFromDb(srcDb: DatabaseSync, dstDb: DatabaseSync, slug: string): void {
  const doc = srcDb
    .prepare(
      'SELECT slug, source, pages, chunks, hash, model, dim, lang, created_at, ocr FROM docs WHERE slug = ?',
    )
    .get(slug) as any;
  if (!doc) throw new Error(`snapshot has no doc '${slug}'`);
  const srcChunks = srcDb
    .prepare('SELECT chunk_id, page, section, text FROM chunks WHERE doc = ? ORDER BY chunk_id')
    .all(slug) as any[];
  if (!srcChunks.length) return;

  const oldIds = (
    dstDb.prepare('SELECT chunk_id FROM chunks WHERE doc = ?').all(slug) as any[]
  ).map((r) => BigInt(r.chunk_id));
  dstDb.exec('BEGIN');
  try {
    if (oldIds.length) {
      forEachIdBatch(oldIds, (batch, ph) => {
        dstDb.prepare(`DELETE FROM vec_chunks WHERE chunk_id IN (${ph})`).run(...batch);
        dstDb.prepare(`DELETE FROM sparse_terms WHERE chunk_id IN (${ph})`).run(...batch);
      });
    }
    dstDb.prepare('DELETE FROM chunks WHERE doc = ?').run(slug);
    dstDb.prepare('DELETE FROM docs WHERE slug = ?').run(slug);

    dstDb
      .prepare(
        'INSERT INTO docs (slug, source, pages, chunks, hash, model, dim, lang, created_at, ocr) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        slug,
        String(doc.source ?? slug),
        Number(doc.pages ?? 0),
        Number(doc.chunks ?? srcChunks.length),
        String(doc.hash ?? ''),
        String(doc.model ?? 'bge-m3'),
        Number(doc.dim ?? DIM),
        doc.lang ?? null,
        doc.created_at ? String(doc.created_at) : new Date().toISOString(),
        String(doc.ocr ?? 'unknown'),
      );

    // chunks → fresh live ids
    const idMap = new Map<number, number>();
    const inserted: Array<{ id: number; text: string }> = [];
    const ins = dstDb.prepare('INSERT INTO chunks (doc, page, section, text) VALUES (?,?,?,?)');
    for (const c of srcChunks) {
      const text = String(c.text ?? '');
      const r = ins.run(slug, Number(c.page ?? 0), String(c.section ?? ''), text);
      const nid = Number(r.lastInsertRowid);
      idMap.set(Number(c.chunk_id), nid);
      inserted.push({ id: nid, text });
    }

    // dense (batch-read from snapshot, written under remapped ids)
    const srcIds = srcChunks.map((c) => Number(c.chunk_id));
    const insVec = dstDb.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?,?)');
    forEachIdBatch(srcIds, (batch, ph) => {
      for (const v of srcDb
        .prepare(`SELECT chunk_id, embedding FROM vec_chunks WHERE chunk_id IN (${ph})`)
        .all(...batch) as any[]) {
        const nid = idMap.get(Number(v.chunk_id));
        if (nid != null && v.embedding) insVec.run(BigInt(nid), Buffer.from(v.embedding));
      }
    });

    // learned-sparse (batched multi-row INSERT: 3.6M single-row execs is the import bottleneck)
    const B = 300;
    forEachIdBatch(srcIds, (batch, ph) => {
      const spRows = srcDb
        .prepare(`SELECT chunk_id, term, weight FROM sparse_terms WHERE chunk_id IN (${ph})`)
        .all(...batch) as any[];
      for (let i = 0; i < spRows.length; i += B) {
        const vals: any[] = [];
        const phs: string[] = [];
        for (const row of spRows.slice(i, i + B)) {
          const nid = idMap.get(Number(row.chunk_id));
          if (nid == null) continue;
          phs.push('(?,?,?)');
          vals.push(nid, String(row.term), Number(row.weight));
        }
        if (phs.length)
          dstDb
            .prepare(`INSERT INTO sparse_terms (chunk_id, term, weight) VALUES ${phs.join(',')}`)
            .run(...vals);
      }
    });

    // Keep BM25 tables current incrementally per imported doc so pulling remote bundles
    // never invalidates the whole corpus or requires a full rebuild.
    updateBm25ForDoc(
      dstDb,
      oldIds.map((x) => Number(x)),
      inserted,
    );

    dstDb.exec('COMMIT');
  } catch (e) {
    dstDb.exec('ROLLBACK');
    throw e;
  }
}

// Import docs from a snapshot produced by exportKb. Vectors are copied verbatim (no
// re-embedding). Merge by default (existing slugs are skipped); replace:true overwrites them.
export async function importKb(
  src: string,
  opts: { replace?: boolean } = {},
): Promise<{ docs: number; chunks: number; skipped: number }> {
  if (!existsSync(src)) throw new Error(`import source not found: ${src}`);
  let tmpDir: string | null = null;
  let tmp: string | null = null;
  let srcDb: DatabaseSync | null = null;
  try {
    if (src.toLowerCase().endsWith('.gz')) {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ra3-import-'));
      tmp = path.join(tmpDir, 'snapshot.sqlite');
      await pipeline(createReadStream(src), createGunzip(), createWriteStream(tmp));
    }
    const srcPath = tmp ?? src;
    if (path.resolve(srcPath) === path.resolve(DB_PATH))
      throw new Error('import source must differ from the live KB file');

    srcDb = new DatabaseSync(srcPath, { allowExtension: true, readOnly: true });
    sqliteVec.load(srcDb);
    for (const t of ['docs', 'chunks', 'vec_chunks', 'sparse_terms']) {
      const r = srcDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?")
        .get(t) as any;
      if (!r) throw new Error(`not a KB snapshot (missing ${t})`);
    }

    const d = getDb();
    const srcDocs = srcDb.prepare('SELECT slug, chunks FROM docs ORDER BY slug').all() as any[];
    // Decide what to copy up front so we can skip the index rebuild when nothing changes.
    const todo: Array<{ slug: string; chunks: number }> = [];
    let skipped = 0;
    for (const doc of srcDocs) {
      const slug = String(doc.slug);
      const exists = d.prepare('SELECT 1 FROM docs WHERE slug = ?').get(slug);
      if (exists && !opts.replace) {
        skipped++;
        continue;
      }
      todo.push({ slug, chunks: Number(doc.chunks ?? 0) });
    }
    if (!todo.length) return { docs: 0, chunks: 0, skipped };

    // Bulk-load optimization: drop the sparse index while inserting (index maintenance per
    // row is the dominant cost at ~3.5M terms), then rebuild it once at the end.
    d.exec('DROP INDEX IF EXISTS idx_sparse_term;');
    let docs = 0;
    let chunks = 0;
    try {
      for (const t of todo) {
        copyDocFromDb(srcDb, d, t.slug);
        docs++;
        chunks += t.chunks;
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      d.exec('CREATE INDEX IF NOT EXISTS idx_sparse_term ON sparse_terms(term);');
      try {
        d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch (e) {
        console.warn('[ra3] WAL checkpoint failed (kb.sqlite-wal may grow):', (e as Error).message);
      }
      invalidateBM25();
    }
    return { docs, chunks, skipped };
  } finally {
    if (srcDb) srcDb.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}
