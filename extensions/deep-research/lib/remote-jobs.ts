// Fire-and-forget remote batch indexing: upload PDFs to your OCR server as
// ONE multi-file async job, close the PC — the server OCRs, chunks, embeds and builds
// per-doc KB sqlite bundles entirely on the server (results persist under
// ~/.ocr-jobs/) — and pull the finished KB bundles back whenever you return.
// The pull is just a download + importKb merge: no chunking/embedding on the
// returning machine (storm-tolerant: retries with backoff).
//
// Pending jobs are tracked in ~/.pi/agent/ra3-pending-jobs.json so the pull can
// be run days later from any machine with the KB + repo.
import { promises as fs, rmSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ocrBaseUrl, markdownToSections, isMarkerErrorStub } from './ocr.ts';
import { chunkSections } from './chunk.ts';
import { embedTexts, ingestChunks, listDocuments, importKb } from './kb-sqlite.ts';
import { slugify } from './shared.ts';

const PENDING_FILE = path.join(os.homedir(), '.pi', 'agent', 'ra3-pending-jobs.json');
const MAX_ATTEMPTS = 8;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface PendingFile {
  stem: string; // server-side result key (= sanitized filename stem)
  name: string; // original filename
  slug: string; // KB slug the result will be ingested under
  source: string; // original local path (recorded as docs.source)
}
export interface PendingJob {
  job_id: string;
  createdAt: number;
  files: PendingFile[];
  pulled?: boolean;
}

export async function readPendingJobs(): Promise<PendingJob[]> {
  try {
    const jobs = JSON.parse(await fs.readFile(PENDING_FILE, 'utf8')) as PendingJob[];
    return Array.isArray(jobs) ? jobs : [];
  } catch {
    return [];
  }
}

async function writePendingJobs(jobs: PendingJob[]): Promise<void> {
  await fs.mkdir(path.dirname(PENDING_FILE), { recursive: true });
  await fs.writeFile(PENDING_FILE, JSON.stringify(jobs, null, 2));
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  attempts = MAX_ATTEMPTS,
): Promise<Response> {
  let lastErr: Error | null = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      lastErr = e as Error;
      if (i < attempts) await sleep(15_000 * i);
    }
  }
  throw lastErr ?? new Error('fetch failed');
}

// Matches server/ocr/ocr-marker.py's stem sanitization so client keys and server keys always agree.
function sanitizeStem(stem: string): string {
  const s = stem
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '');
  return s || 'doc';
}

// Upload one or more PDFs as a single remote job; record it as pending.
export async function submitRemoteJob(
  sources: string[],
  opts: { name?: string } = {},
): Promise<{ job_id: string; files: PendingFile[]; pending: PendingJob[] }> {
  const base = ocrBaseUrl();
  if (!base) throw new Error('OCR_BASE_URL is not set (remote submit needs the OCR server)');
  if (!sources.length) throw new Error('submit needs at least one PDF path');

  const fd = new FormData();
  const files: PendingFile[] = [];
  const slugMap: Record<string, string> = {};
  const usedStems = new Set<string>();
  const multi = sources.length > 1;
  for (const src of sources) {
    const buf = await fs.readFile(src);
    const name = path.basename(src);
    const rawStem = name.replace(/\.pdf$/i, '') || 'doc';
    const baseStem = sanitizeStem(rawStem);
    let stem = baseStem;
    let idx = 2;
    while (usedStems.has(stem)) {
      stem = `${baseStem}_${idx++}`;
    }
    usedStems.add(stem);
    const slug = opts.name
      ? multi
        ? slugify(`${opts.name}-${stem}`)
        : slugify(opts.name)
      : slugify(stem);
    files.push({ stem, name, slug, source: src });
    slugMap[stem] = slug;
    fd.append(
      'files',
      new Blob([buf as unknown as BlobPart], { type: 'application/pdf' }),
      `${stem}.pdf`,
    );
  }
  // ask the server to also build per-doc KB bundles (chunk + embed + sqlite)
  fd.append('kb', '1');
  fd.append('slugs', JSON.stringify(slugMap));

  const resp = await fetchWithRetry(`${base}/jobs`, {
    method: 'POST',
    body: fd,
    signal: AbortSignal.timeout(600_000), // big multi-PDF uploads over a slow tunnel
  });
  if (!resp.ok) {
    throw new Error(
      `remote submit failed: HTTP ${resp.status} ${(await resp.text()).slice(0, 300)}`,
    );
  }
  const data = await resp.json();
  const pending = await readPendingJobs();
  const entry: PendingJob = { job_id: String(data.job_id), createdAt: Date.now(), files };
  pending.push(entry);
  await writePendingJobs(pending);
  return { job_id: entry.job_id, files, pending };
}

export async function remoteJobStatus(job_id: string): Promise<any> {
  const base = ocrBaseUrl();
  if (!base) return { status: 'unknown', error: 'no OCR_BASE_URL' };
  const resp = await fetchWithRetry(`${base}/jobs/${job_id}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`job status failed: HTTP ${resp.status}`);
  return resp.json();
}

// Fetch every finished pending job and ingest it into the KB. Idempotent:
// already-pulled jobs and already-indexed slugs are skipped unless replace.
export async function pullFinishedJobs(opts: { replace?: boolean } = {}): Promise<{
  pulled: string[];
  waiting: string[];
  failed: { job_id: string; error: string }[];
}> {
  const base = ocrBaseUrl();
  if (!base) throw new Error('OCR_BASE_URL is not set (pull needs the OCR server)');
  const pending = await readPendingJobs();
  const existing = new Set(listDocuments().map((d) => d.slug));
  const pulled: string[] = [];
  const waiting: string[] = [];
  const failed: { job_id: string; error: string }[] = [];

  for (const job of pending) {
    if (job.pulled) continue;
    let st: any = null;
    try {
      st = await remoteJobStatus(job.job_id);
    } catch (e) {
      failed.push({ job_id: job.job_id, error: (e as Error).message });
      continue;
    }
    if (st.status === 'queued' || st.status === 'processing') {
      waiting.push(`${job.job_id} (${st.progress ?? 'queued'})`);
      continue;
    }
    if (st.status === 'not_found') {
      failed.push({ job_id: job.job_id, error: 'job not found on server' });
      continue;
    }
    if (st.status === 'error') {
      failed.push({ job_id: job.job_id, error: st.error ?? 'job error' });
      continue;
    }
    if (st.status !== 'done') {
      waiting.push(`${job.job_id} (${st.status})`);
      continue;
    }

    const results = st.results ?? {};
    let jobFailed = false;
    for (const f of job.files) {
      if (existing.has(f.slug) && !opts.replace) {
        pulled.push(`${f.slug} (already indexed, skipped)`);
        continue;
      }
      // Fall back to sanitized stem lookup for pending jobs created before stem sanitization.
      const entry = results[f.stem] ?? results[sanitizeStem(f.stem)] ?? {};
      if (typeof entry.error === 'string' && entry.error) {
        failed.push({ job_id: job.job_id, error: `${f.slug}: ${entry.error}` });
        jobFailed = true;
        continue;
      }
      // Preferred path: the server already chunked + embedded -> download the KB
      // bundle and merge it (no local OCR/chunk/embed work at all).
      let bundleErr: string | null = null;
      if (typeof entry.kb_bundle === 'string') {
        try {
          const res = await importKbBundle(base, job.job_id, f.slug, entry.kb_bundle);
          pulled.push(`${f.slug} (bundle: ${res.chunks} chunks, ${res.pages}p)`);
          existing.add(f.slug);
          continue;
        } catch (e) {
          bundleErr = (e as Error).message;
          // fall through to the markdown path below (bundle broken -> rebuild locally)
        }
      }
      // Fallback: plain markdown, chunk + embed + ingest locally (legacy jobs or bundle error).
      const md = entry.md_content;
      const stub = typeof md === 'string' ? isMarkerErrorStub(md) : null;
      if (typeof md !== 'string' || !md.trim() || stub) {
        const reason =
          stub ??
          (entry.kb_error ? `kb bundle failed on server: ${entry.kb_error}` : null) ??
          bundleErr ??
          `no OCR result for ${f.stem}`;
        failed.push({ job_id: job.job_id, error: `${f.slug}: ${reason}` });
        jobFailed = true;
        continue;
      }
      try {
        const sections = markdownToSections(md);
        const pageCount = sections.reduce((m, s) => Math.max(m, s.page), 1) || 1;
        const chunks = chunkSections(sections, 2000);
        const { dense, sparse } = await embedTexts(chunks.map((c) => c.text));
        ingestChunks({
          slug: f.slug,
          source: f.source,
          pages: pageCount,
          chunks,
          dense,
          sparse,
          ocr: 'marker',
        });
        existing.add(f.slug);
        pulled.push(`${f.slug} (${chunks.length} chunks, ${pageCount}p)`);
      } catch (e) {
        failed.push({ job_id: job.job_id, error: `${f.slug}: ${(e as Error).message}` });
        jobFailed = true;
      }
    }
    if (!jobFailed) job.pulled = true;
  }

  await writePendingJobs(pending);
  return { pulled, waiting, failed };
}

// Download a server-built KB bundle (.sqlite.gz) and merge it into the local KB
// with importKb (which handles .gz and skips existing slugs unless replace).
async function importKbBundle(
  base: string,
  jobId: string,
  slug: string,
  relPath: string,
): Promise<{ chunks: number; pages: number }> {
  const safe = relPath.split('/').pop() ?? `${slug}.sqlite.gz`;
  const resp = await fetchWithRetry(`${base}/jobs/${jobId}/kb/${slug}`, {
    signal: AbortSignal.timeout(600_000),
  });
  if (!resp.ok) throw new Error(`bundle download failed: HTTP ${resp.status}`);
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ra3-pull-'));
  const tmpFile = path.join(tmpDir, safe);
  try {
    await fs.writeFile(tmpFile, Buffer.from(await resp.arrayBuffer()));
    const res = await importKb(tmpFile, { replace: true });
    const docs = listDocuments();
    const doc = docs.find((d) => d.slug === slug);
    return { chunks: doc?.chunks ?? res.chunks, pages: doc?.pages ?? 0 };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
