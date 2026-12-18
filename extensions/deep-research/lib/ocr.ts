// Optional OCR backend for scanned/image PDFs.
//
// pdfjs (lib/chunk.ts) extracts text natively for text-based PDFs but yields
// almost nothing for scanned pages. When OCR_MODE says so (default: always),
// document_index routes the PDF to a self-hosted OCR server reached via
// OCR_BASE_URL (default http://localhost:8002). Servers ship in server/:
// Marker 2 / Surya 2 (`server/ocr/`, GPU: exact LaTeX math on every page via
// --force_ocr) and Tesseract (`server/ocr-light/`, CPU: plain text only). Both
// implement POST /file_parse -> {results: {<stem>: {md_content}}}; the server
// is responsible for emitting <!-- page N --> markers so the per-page split
// below assigns correct KB page numbers.
//
// OCR_BASE_URL is optional: unset or unreachable → document_index simply
// indexes whatever pdfjs extracted (scanned PDFs will be near-empty).
export interface OcrSection {
  heading: string;
  page: number;
  text: string;
}

export function ocrBaseUrl(): string | undefined {
  const u = (process.env.OCR_BASE_URL ?? 'http://localhost:8002').trim().replace(/\/+$/, '');
  return u || undefined;
}

// When to run OCR on a document. Settings-driven (env), NOT an agent parameter:
//   "always" (default) — every doc goes through the OCR server (exact math everywhere)
//   "auto"             — only scanned/image PDFs (pdfjs text density below the threshold)
//   "off"              — never OCR
export function ocrMode(): 'always' | 'auto' | 'off' {
  const m = (process.env.OCR_MODE ?? 'always').trim().toLowerCase();
  return m === 'auto' ? 'auto' : m === 'off' ? 'off' : 'always';
}

const MIN_CHARS_PER_PAGE = 40;

// A PDF is "scanned" if pdfjs produced very little text per page (image-only
// pages). Below the threshold we route to OCR.
export function isScannedPdf(sections: { text: string }[], pageCount: number): boolean {
  if (pageCount <= 0) return false;
  const total = sections.reduce((a, s) => a + s.text.length, 0);
  return total / pageCount < MIN_CHARS_PER_PAGE;
}

const EXPLICIT_PAGE_MARKERS = [
  /<!--\s*page\s*(\d+)\s*-->/gi,
  /-{5,}\s*page\s*(\d+)\s*-{5,}/gi,
  /={5,}\s*page\s*(\d+)\s*={5,}/gi,
];

const MARKER_ERR_RE = /^<!--\s*marker\s+(?:failed|timeout)\b([\s\S]*?)-->$/i;

export function isMarkerErrorStub(md: string): string | null {
  const m = md.trim().match(MARKER_ERR_RE);
  return m ? m[0].replace(/^<!--\s*|\s*-->$/g, '').trim() : null;
}

function splitNumberedPages(md: string): Array<{ page: number; text: string }> | null {
  // Match explicit server-emitted page markers (not body markdown headings like "## Page 2")
  // and preserve the real page number N so blank pages never shift later pages.
  const hits: { idx: number; len: number; page: number }[] = [];
  for (const re of EXPLICIT_PAGE_MARKERS) {
    for (const m of md.matchAll(re)) {
      const page = parseInt(m[1], 10);
      if (!Number.isNaN(page) && page >= 1) {
        hits.push({ idx: m.index ?? 0, len: m[0].length, page });
      }
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.idx - b.idx);
  const out: Array<{ page: number; text: string }> = [];
  const lead = md.slice(0, hits[0].idx).trim();
  if (lead) out.push({ page: Math.max(1, hits[0].page - 1), text: lead });
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i].idx + hits[i].len;
    const end = i + 1 < hits.length ? hits[i + 1].idx : md.length;
    const text = md.slice(start, end).trim();
    if (text) out.push({ page: hits[i].page, text });
  }
  return out;
}

// Marker/Surya block tree → per-page sections. The server emits <!-- page N -->
// markers (splitNumberedPages above); if the markdown has no explicit markers,
// fall back to form-feeds (\f), then markdown headings, else a single section.
export function markdownToSections(md: string): OcrSection[] {
  const numbered = splitNumberedPages(md);
  if (numbered && numbered.length) {
    return numbered.map(({ page, text }) => ({ heading: `Page ${page}`, page, text }));
  }
  if (md.includes('\f')) {
    const ffPages = md.split('\f');
    const out: OcrSection[] = [];
    for (let i = 0; i < ffPages.length; i++) {
      const text = ffPages[i].trim();
      if (text) out.push({ heading: `Page ${i + 1}`, page: i + 1, text });
    }
    if (out.length) return out;
  }
  // No page markers: split on markdown headings (# / ## / ### ...).
  const sections: OcrSection[] = [];
  let cur: { heading: string; lines: string[] } | null = null;
  for (const line of md.split('\n')) {
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      if (cur && cur.lines.join('\n').trim()) {
        sections.push({ heading: cur.heading, page: 1, text: cur.lines.join('\n').trim() });
      }
      cur = { heading: h[2].trim() || '(section)', lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    } else {
      cur = { heading: '', lines: [line] };
    }
  }
  if (cur && cur.lines.join('\n').trim()) {
    sections.push({ heading: cur.heading, page: 1, text: cur.lines.join('\n').trim() });
  }
  return sections.length ? sections : [{ heading: '', page: 1, text: md }];
}

const OCR_JOB_TIMEOUT_MS = 130 * 60 * 1000; // client cap must be ≥ server OCR_TIMEOUT (default 7200s = 120 min)
const OCR_POLL_MS = 15_000;

function mdResult(md: string) {
  return { sections: markdownToSections(md), pageCount: sectionsPageGuess(md) };
}

// Storm-friendly OCR: POST /jobs (async) returns a job id immediately, the server
// computes in the background, and we poll GET /jobs/{id} with tiny requests —
// each poll needs only a short tunnel window, so VPN flap storms can't kill a
// 20-minute OCR run. Falls back to the sync /file_parse contract for servers
// that don't implement /jobs (e.g. ocr-light/Tesseract).
export async function ocrPdf(
  buf: Uint8Array,
  baseUrl: string,
  progress?: (msg: string) => void,
): Promise<{ sections: OcrSection[]; pageCount: number }> {
  const makeFd = () => {
    const fd = new FormData();
    fd.append(
      'files',
      new Blob([buf as unknown as BlobPart], { type: 'application/pdf' }),
      'paper.pdf',
    );
    return fd;
  };

  // 1) async job: single upload, immediate job_id
  let jobId: string | null = null;
  let resp: Response;
  try {
    progress?.('Submitting OCR job to server (async; upload once, result when ready)...');
    resp = await fetch(`${baseUrl}/jobs`, {
      method: 'POST',
      body: makeFd(),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    // network failure (tunnel down): let the caller (queue) retry — the job
    // was never accepted, nothing is lost
    throw new Error('OCR job submission failed (server unreachable)');
  }
  if (resp.ok) {
    const data = await resp.json();
    jobId = typeof data?.job_id === 'string' ? data.job_id : null;
  } else if (resp.status !== 404 && resp.status !== 405) {
    // Only 404/405 indicates a server without /jobs (e.g. ocr-light). 5xx or 4xx
    // errors should fail directly instead of re-uploading to /file_parse.
    const body = await resp.text().catch(() => '');
    throw new Error(`OCR request failed: HTTP ${resp.status} ${body.slice(0, 300)}`);
  }

  if (jobId) {
    // 2) poll with tiny requests; survive long tunnel outages within the deadline
    const deadline = Date.now() + OCR_JOB_TIMEOUT_MS;
    let lastStatus = 'queued';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, OCR_POLL_MS));
      try {
        const r = await fetch(`${baseUrl}/jobs/${jobId}`, { signal: AbortSignal.timeout(15_000) });
        if (r.status === 404) {
          throw new Error(`OCR job ${jobId} not found on server`);
        }
        if (!r.ok) continue; // transient server hiccup: keep polling
        const st = await r.json();
        lastStatus = st?.status ?? lastStatus;
        if (lastStatus === 'not_found') {
          throw new Error(`OCR job ${jobId} not found on server`);
        }
        if (lastStatus === 'error') {
          throw new Error(`OCR job failed: ${st?.error ?? 'unknown error'}`);
        }
        if (lastStatus === 'done') {
          const md = typeof st?.md_content === 'string' ? st.md_content : '';
          const stub = md ? isMarkerErrorStub(md) : null;
          if (stub) {
            throw new Error(`OCR job failed: ${stub}`);
          }
          if (!md.trim()) {
            throw new Error(`OCR job ${jobId} returned no markdown content`);
          }
          progress?.('OCR complete (async job)');
          return mdResult(md);
        }
        progress?.(
          `OCR job ${lastStatus} on server (${Math.round((Date.now() - (deadline - OCR_JOB_TIMEOUT_MS)) / 1000)}s elapsed)...`,
        );
      } catch (e) {
        if (
          e instanceof Error &&
          /OCR job (?:failed|.+ not found|.+ returned no markdown)/.test(e.message)
        ) {
          throw e;
        }
        progress?.('OCR server unreachable while polling — will retry...');
      }
    }
    throw new Error(
      `OCR job ${jobId} timed out after ${Math.round(OCR_JOB_TIMEOUT_MS / 60000)} min (last status: ${lastStatus})`,
    );
  }

  // 3) sync fallback (servers without /jobs)
  progress?.('Submitting to OCR server (sync /file_parse)...');
  const syncResp = await fetch(`${baseUrl}/file_parse`, {
    method: 'POST',
    body: makeFd(),
    signal: AbortSignal.timeout(30 * 60 * 1000),
  });
  if (!syncResp.ok) {
    const body = await syncResp.text().catch(() => '');
    throw new Error(`OCR request failed: HTTP ${syncResp.status} ${body.slice(0, 300)}`);
  }
  const data = await syncResp.json();
  // Results are keyed by upload filename stem (e.g. "paper"), not "paper.pdf".
  let md: unknown;
  const results = data?.results;
  if (results && typeof results === 'object') {
    const keys = Object.keys(results);
    if (keys.length) md = results[keys[0]]?.md_content;
  }
  if (typeof md !== 'string' || !md.trim()) {
    throw new Error('OCR returned no markdown content');
  }
  const stub = isMarkerErrorStub(md);
  if (stub) {
    throw new Error(`OCR request failed: ${stub}`);
  }
  return mdResult(md);
}

// Best-effort page count from the markdown (used for docs.pages metadata only).
function sectionsPageGuess(md: string): number {
  let max = 0;
  for (const re of EXPLICIT_PAGE_MARKERS) {
    for (const m of md.matchAll(re)) {
      const n = parseInt(m[1], 10);
      if (!Number.isNaN(n) && n > max) max = n;
    }
  }
  if (max > 0) return max;
  if (md.includes('\f')) return md.split('\f').length;
  return 1;
}
