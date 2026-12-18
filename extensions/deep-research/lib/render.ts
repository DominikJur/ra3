// Human-readable TUI renderers (renderCall + renderResult) for all 12 RA³ tools.
// Matches pi's native tool styling (bold toolTitle, accent primary args, muted metadata,
// compact collapsed summary with ctrl+o expand) so no raw JSON dumps appear in the TUI.
import path from 'node:path';
import os from 'node:os';
import { Text, type Component } from '@earendil-works/pi-tui';
import {
  formatSize,
  keyHint,
  type AgentToolResult,
  type Theme,
  type ToolRenderResultOptions,
} from '@earendil-works/pi-coding-agent';

type RenderCtx = { lastComponent?: Component } | undefined;

function reuseText(content: string, ctx?: RenderCtx): Component {
  if (ctx?.lastComponent instanceof Text) {
    ctx.lastComponent.setText(content);
    return ctx.lastComponent;
  }
  return new Text(content, 0, 0);
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function shortSource(src: string, max = 64): string {
  const s = src.trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return clip(s.replace(/^https?:\/\//i, ''), max);
  const norm = s.replace(/\\/g, '/');
  const home = os.homedir().replace(/\\/g, '/');
  const display = norm.toLowerCase().startsWith(`${home.toLowerCase()}/`)
    ? `~${norm.slice(home.length)}`
    : norm;
  if (display.length <= max) return display;
  const base = path.basename(display);
  const parent = path.basename(path.dirname(display));
  return parent && parent !== '.' ? `…/${parent}/${base}` : clip(base, max);
}

function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}

function expandLine(count: number, label: string, theme: Theme, more = true): string {
  const prefix = more ? `+${count} more ${label}` : `${count} ${label}`;
  let hint = '';
  try {
    hint = keyHint('app.tools.expand', 'to expand');
  } catch {
    hint = '';
  }
  const plainHint = hint.replace(/\x1b\[[0-9;]*m/g, '').trim();
  const keyPart =
    plainHint && plainHint !== 'to expand'
      ? hint
      : `${theme.fg('dim', 'ctrl+o')}${theme.fg('muted', ' to expand')}`;
  return `${theme.fg('muted', `... (${prefix}, `)}${keyPart}${theme.fg('muted', ')')}`;
}

function title(name: string, theme: Theme): string {
  return theme.fg('toolTitle', theme.bold(name));
}

function firstText(result: AgentToolResult<any>): string {
  for (const c of result.content ?? []) {
    if (c.type === 'text' && c.text) return c.text;
  }
  return '';
}

function renderPartialOrError(
  result: AgentToolResult<any>,
  options: ToolRenderResultOptions,
  theme: Theme,
  ctx?: RenderCtx,
): Component | null {
  if (options.isPartial) {
    const msg = firstText(result).trim();
    return reuseText(msg ? `\n${theme.fg('muted', clip(msg, 120))}` : '', ctx);
  }
  const err = result.details?.error;
  if (typeof err === 'string' && err) {
    return reuseText(`\n${theme.fg('error', err)}`, ctx);
  }
  return null;
}

function formatAuthors(authors: unknown): string {
  if (!Array.isArray(authors) || !authors.length) return '';
  const list = authors.map((a) => String(a ?? '').trim()).filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} & ${list[1]}`;
  return `${list[0]} et al.`;
}

function formatPaperLines(papers: any[], expanded: boolean, theme: Theme): string[] {
  const maxShow = expanded ? papers.length : 5;
  const lines: string[] = [];
  for (const p of papers.slice(0, maxShow)) {
    const yr = p.year ? theme.fg('muted', String(p.year)) : theme.fg('dim', 'n.d.');
    const t = theme.fg('text', clip(String(p.title ?? p.citationText ?? '(untitled)'), 76));
    const auth = formatAuthors(p.authors);
    const meta: string[] = [];
    if (auth) meta.push(auth);
    if (typeof p.citationCount === 'number') meta.push(`${p.citationCount} cites`);
    if (p.doi) meta.push(`DOI:${p.doi}`);
    else if (p.arxiv) meta.push(`arXiv:${p.arxiv}`);
    if (p.openAccessPdf) meta.push('OA');
    lines.push(`  ${yr}  ${t}`);
    if (meta.length) {
      lines.push(`        ${theme.fg('muted', meta.join(' · '))}`);
    }
    if (expanded && p.abstract) {
      lines.push(`        ${theme.fg('dim', clip(String(p.abstract), 180))}`);
    }
  }
  if (papers.length > maxShow) {
    lines.push(`  ${expandLine(papers.length - maxShow, 'papers', theme)}`);
  }
  return lines;
}

// ---- per-tool renderers ----------------------------------------------------

export const toolRenderers = {
  document_search: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const q = args?.query ? theme.fg('accent', `"${clip(String(args.query), 72)}"`) : '';
      const flags: string[] = [];
      if (args?.docs) flags.push(`in ${clip(String(args.docs), 40)}`);
      if (args?.pageFrom != null || args?.pageTo != null) {
        flags.push(`p.${args.pageFrom ?? ''}–${args.pageTo ?? ''}`);
      }
      if (args?.section) flags.push(`§${clip(String(args.section), 24)}`);
      if (args?.k != null) flags.push(`k=${args.k}`);
      if (args?.keyword === false) flags.push('dense-only');
      const tail = flags.length ? ` ${theme.fg('muted', flags.join(' · '))}` : '';
      return reuseText(`${title('document_search', theme)}${q ? ` ${q}` : ''}${tail}`, ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const hits: any[] = Array.isArray(d.results) ? d.results : [];
      const lines: string[] = [];
      const mode = d.dense ? 'hybrid' : 'BM25-only';
      const headParts = [`${hits.length} hit${hits.length === 1 ? '' : 's'}`, mode];
      if (d.dense && typeof d.strength === 'number' && d.strength > 0) {
        headParts.push(`top ${d.strength.toFixed(2)}`);
      }
      lines.push(theme.fg(hits.length ? 'muted' : 'warning', headParts.join(' · ')));
      if (d.message) lines.push(theme.fg('warning', clip(String(d.message), 120)));

      const maxShow = options.expanded ? hits.length : 4;
      for (const h of hits.slice(0, maxShow)) {
        const loc = `${theme.fg('accent', String(h.doc))} ${theme.fg('muted', `p.${h.page}`)}`;
        const score = theme.fg('dim', `[${Number(h.score ?? 0).toFixed(3)}]`);
        const sec =
          h.section && h.section !== '(preamble)'
            ? ` ${theme.fg('dim', clip(String(h.section), 36))}`
            : '';
        lines.push(`  ${loc} ${score}${sec}`);
        if (h.snippet) {
          const snipMax = options.expanded ? 220 : 84;
          lines.push(`    ${theme.fg('toolOutput', clip(String(h.snippet), snipMax))}`);
        }
      }
      if (hits.length > maxShow) {
        lines.push(`  ${expandLine(hits.length - maxShow, 'hits', theme)}`);
      }
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  document_page: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const doc = args?.doc ? theme.fg('accent', String(args.doc)) : '';
      const pg = args?.page != null ? theme.fg('warning', `p.${args.page}`) : '';
      const parts = [title('document_page', theme), doc, pg].filter(Boolean);
      return reuseText(parts.join(' '), ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const pageText = String(d.text ?? firstText(result) ?? '');
      const meta: string[] = [];
      if (d.section && d.section !== '(preamble)') meta.push(clip(String(d.section), 48));
      meta.push(`${fmtNum(pageText.length)} chars`);
      if (typeof d.chunks === 'number') {
        meta.push(`${d.chunks} chunk${d.chunks === 1 ? '' : 's'}`);
      }
      const lines: string[] = [theme.fg('muted', meta.join(' · '))];
      const textLines = pageText.split('\n').filter((l) => l.trim().length > 0);
      const maxLines = options.expanded ? textLines.length : 4;
      for (const l of textLines.slice(0, maxLines)) {
        lines.push(`  ${theme.fg('toolOutput', options.expanded ? l : clip(l, 110))}`);
      }
      if (textLines.length > maxLines) {
        lines.push(`  ${expandLine(textLines.length - maxLines, 'lines', theme)}`);
      }
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  document_index: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const src = args?.source ? theme.fg('accent', shortSource(String(args.source))) : '';
      const name = args?.name ? theme.fg('muted', `→ ${args.name}`) : '';
      const reindex = args?.reindex ? theme.fg('warning', '[reindex]') : '';
      const parts = [title('document_index', theme), src, name, reindex].filter(Boolean);
      return reuseText(parts.join(' '), ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      if (d.status === 'already_indexed') {
        return reuseText(
          `\n${theme.fg('muted', `✓ already indexed · ${d.slug} (${d.pages}p, ${d.chunks} chunks)`)}`,
          ctx,
        );
      }
      return reuseText(
        `\n${theme.fg('success', `queued #${d.job_id ?? '?'}`)} ${theme.fg('text', String(d.label ?? ''))} ${theme.fg('dim', '(background · /doc_status)')}`,
        ctx,
      );
    },
  },

  document_status: {
    renderCall(_args: any, theme: Theme, ctx?: RenderCtx): Component {
      return reuseText(title('document_status', theme), ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const docs: any[] = Array.isArray(d.docs) ? d.docs : [];
      const queue: any[] = Array.isArray(d.queue) ? d.queue : [];
      const recent: any[] = Array.isArray(d.recent) ? d.recent : [];
      const pendingRemote = Number(d.pendingRemote ?? 0);

      const summary = [`${docs.length} indexed`, `${queue.length} queued`];
      if (pendingRemote > 0) summary.push(`${pendingRemote} remote pending`);
      const lines: string[] = [theme.fg('muted', summary.join(' · '))];

      const maxQueue = options.expanded ? queue.length : 4;
      for (const j of queue.slice(0, maxQueue)) {
        const icon = j.status === 'processing' ? theme.fg('accent', '▸') : theme.fg('dim', '·');
        const prog = j.progress ? ` ${theme.fg('dim', clip(String(j.progress), 64))}` : '';
        lines.push(`  ${icon} ${theme.fg('text', String(j.label))}${prog}`);
      }
      if (queue.length > maxQueue) {
        lines.push(`  ${expandLine(queue.length - maxQueue, 'queued jobs', theme)}`);
      }

      const failedRecent = recent.filter((j) => j.status === 'error');
      const showRecent = options.expanded ? recent : failedRecent.slice(0, 2);
      for (const j of showRecent) {
        const ok = j.status === 'done';
        const icon = ok ? theme.fg('success', '✓') : theme.fg('error', '✗');
        const detail = ok ? `${j.chunks ?? '?'} ch` : clip(String(j.error ?? 'failed'), 64);
        lines.push(`  ${icon} ${theme.fg('text', String(j.label))} ${theme.fg('muted', detail)}`);
      }

      if (options.expanded && docs.length) {
        const showDocs = docs.slice(0, 30);
        lines.push(theme.fg('dim', `  documents (${docs.length}):`));
        for (const doc of showDocs) {
          lines.push(
            `    ${theme.fg('accent', String(doc.slug))} ${theme.fg('muted', `${doc.pages}p · ${doc.chunks}ch · ${doc.ocr ?? ''}`)}`,
          );
        }
        if (docs.length > showDocs.length) {
          lines.push(
            theme.fg(
              'dim',
              `    ... (+${docs.length - showDocs.length} more; browse with /doc_status)`,
            ),
          );
        }
      } else if (
        !options.expanded &&
        docs.length > 0 &&
        queue.length === 0 &&
        failedRecent.length === 0
      ) {
        lines.push(`  ${expandLine(docs.length, 'docs', theme)}`);
      }

      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  document_export_kb: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const dest = args?.dest ? theme.fg('accent', shortSource(String(args.dest))) : '';
      const gz = args?.gzip ? theme.fg('muted', '[gzip]') : '';
      const parts = [title('document_export_kb', theme), dest, gz].filter(Boolean);
      return reuseText(parts.join(' '), ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const size = typeof d.bytes === 'number' ? formatSize(d.bytes) : '';
      return reuseText(
        `\n${theme.fg('success', '✓')} ${theme.fg('text', `${d.docs ?? 0} docs (${fmtNum(Number(d.chunks ?? 0))} chunks${size ? `, ${size}` : ''})`)} ${theme.fg('muted', `→ ${shortSource(String(d.dest ?? ''))}`)}`,
        ctx,
      );
    },
  },

  document_import_kb: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const src = args?.source ? theme.fg('accent', shortSource(String(args.source))) : '';
      const rep = args?.replace ? theme.fg('warning', '[replace]') : '';
      const parts = [title('document_import_kb', theme), src, rep].filter(Boolean);
      return reuseText(parts.join(' '), ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const parts = [`imported ${d.docs ?? 0} docs (${fmtNum(Number(d.chunks ?? 0))} chunks)`];
      if (d.skipped) parts.push(`skipped ${d.skipped}`);
      return reuseText(`\n${theme.fg('success', '✓')} ${theme.fg('text', parts.join(' · '))}`, ctx);
    },
  },

  document_submit: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const srcs: string[] = Array.isArray(args?.sources) ? args.sources : [];
      const preview = srcs
        .slice(0, 3)
        .map((s) => path.basename(String(s)))
        .join(', ');
      const more = srcs.length > 3 ? ` +${srcs.length - 3}` : '';
      const info = srcs.length
        ? theme.fg('accent', `${srcs.length} PDF${srcs.length === 1 ? '' : 's'}`) +
          theme.fg('muted', ` (${clip(preview, 54)}${more})`)
        : '';
      const name = args?.name ? ` ${theme.fg('muted', `prefix=${args.name}`)}` : '';
      return reuseText(`${title('document_submit', theme)}${info ? ` ${info}` : ''}${name}`, ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const files: any[] = Array.isArray(d.files) ? d.files : [];
      const lines = [
        `${theme.fg('success', '✓ submitted')} ${theme.fg('accent', String(d.job_id ?? ''))} ${theme.fg('muted', `· ${files.length} file${files.length === 1 ? '' : 's'}`)}`,
      ];
      const maxShow = options.expanded ? files.length : 4;
      for (const f of files.slice(0, maxShow)) {
        lines.push(`  ${theme.fg('text', String(f.name))} ${theme.fg('dim', `→ ${f.slug}`)}`);
      }
      if (files.length > maxShow) {
        lines.push(`  ${expandLine(files.length - maxShow, 'files', theme)}`);
      }
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  document_pull: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const rep = args?.replace ? ` ${theme.fg('warning', '[replace]')}` : '';
      return reuseText(`${title('document_pull', theme)}${rep}`, ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const pulled: string[] = Array.isArray(d.pulled) ? d.pulled : [];
      const waiting: string[] = Array.isArray(d.waiting) ? d.waiting : [];
      const failed: any[] = Array.isArray(d.failed) ? d.failed : [];
      const lines = [
        theme.fg(
          'muted',
          `pulled ${pulled.length} · waiting ${waiting.length} · failed ${failed.length}`,
        ),
      ];
      const maxShow = options.expanded ? 100 : 4;
      for (const p of pulled.slice(0, maxShow)) {
        lines.push(`  ${theme.fg('success', '✓')} ${theme.fg('text', p)}`);
      }
      for (const w of waiting.slice(0, maxShow)) {
        lines.push(`  ${theme.fg('dim', '…')} ${theme.fg('muted', w)}`);
      }
      for (const f of failed.slice(0, maxShow)) {
        lines.push(
          `  ${theme.fg('error', '✗')} ${theme.fg('text', String(f.job_id ?? ''))} ${theme.fg('error', clip(String(f.error ?? ''), 80))}`,
        );
      }
      const hidden =
        Math.max(0, pulled.length - maxShow) +
        Math.max(0, waiting.length - maxShow) +
        Math.max(0, failed.length - maxShow);
      if (hidden > 0) lines.push(`  ${expandLine(hidden, 'items', theme)}`);
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  academic_graph_search: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const q = args?.query ? theme.fg('accent', `"${clip(String(args.query), 68)}"`) : '';
      const flags: string[] = [];
      if (args?.yearFrom != null || args?.yearTo != null) {
        flags.push(`${args.yearFrom ?? ''}–${args.yearTo ?? ''}`);
      }
      if (args?.limit != null) flags.push(`limit=${args.limit}`);
      const tail = flags.length ? ` ${theme.fg('muted', flags.join(' · '))}` : '';
      return reuseText(`${title('academic_graph_search', theme)}${q ? ` ${q}` : ''}${tail}`, ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const papers: any[] = Array.isArray(d.papers) ? d.papers : [];
      const srcLabel = d.source === 'crossref' ? 'Crossref' : 'Semantic Scholar';
      const totalStr = typeof d.total === 'number' ? ` / ${fmtNum(d.total)}` : '';
      const lines = [
        theme.fg('muted', `${papers.length}${totalStr} papers (${srcLabel})`),
        ...formatPaperLines(papers, options.expanded, theme),
      ];
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  academic_citations: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const dir = args?.direction === 'references' ? 'references' : 'citations';
      const id = args?.paperId ? theme.fg('accent', clip(String(args.paperId), 56)) : '';
      const flags = [dir];
      if (args?.limit != null) flags.push(`limit=${args.limit}`);
      return reuseText(
        `${title('academic_citations', theme)}${id ? ` ${id}` : ''} ${theme.fg('muted', `(${flags.join(' · ')})`)}`,
        ctx,
      );
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const papers: any[] = Array.isArray(d.papers) ? d.papers : [];
      const singular = d.direction === 'references' ? 'reference' : 'citation';
      const dir = papers.length === 1 ? singular : `${singular}s`;
      const srcLabel = d.source === 'crossref' ? 'Crossref' : 'Semantic Scholar';
      const lines = [
        theme.fg('muted', `${papers.length} ${dir} (${srcLabel})`),
        ...formatPaperLines(papers, options.expanded, theme),
      ];
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  unpaywall_resolver: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const doi = args?.doi ? ` ${theme.fg('accent', String(args.doi))}` : '';
      return reuseText(`${title('unpaywall_resolver', theme)}${doi}`, ctx);
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const badge = d.is_oa
        ? theme.fg('success', `OA (${d.oa_status ?? 'open'})`)
        : theme.fg('warning', 'closed access');
      const titleText = d.title ? ` ${theme.fg('text', clip(String(d.title), 80))}` : '';
      const yr = d.year ? ` ${theme.fg('muted', `(${d.year})`)}` : '';
      const lines = [`${badge}${titleText}${yr}`];
      if (d.pdf) lines.push(`  ${theme.fg('mdLinkUrl', String(d.pdf))}`);
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },

  pdf_extract: {
    renderCall(args: any, theme: Theme, ctx?: RenderCtx): Component {
      const target = args?.url
        ? theme.fg('accent', shortSource(String(args.url)))
        : args?.doi
          ? theme.fg('accent', String(args.doi))
          : '';
      const mode = args?.mode === 'render' ? 'render' : 'text';
      const flags = [mode];
      if (mode === 'render' && args?.pages) flags.push(`p.${args.pages}`);
      if (mode === 'render' && args?.dpi) flags.push(`${args.dpi}dpi`);
      return reuseText(
        `${title('pdf_extract', theme)}${target ? ` ${target}` : ''} ${theme.fg('muted', `(${flags.join(' · ')})`)}`,
        ctx,
      );
    },
    renderResult(
      result: AgentToolResult<any>,
      options: ToolRenderResultOptions,
      theme: Theme,
      ctx?: RenderCtx,
    ): Component {
      const early = renderPartialOrError(result, options, theme, ctx);
      if (early) return early;
      const d = result.details ?? {};
      const pages: any[] = Array.isArray(d.pages) ? d.pages : [];
      const summary = [`${d.pageCount ?? '?'} pages`];
      if (pages.length)
        summary.push(`${pages.length} rendered PNG${pages.length === 1 ? '' : 's'}`);
      if (d.renderTruncated) summary.push('truncated at 30');
      const lines = [
        `${theme.fg('success', '✓')} ${theme.fg('text', summary.join(' · '))} ${theme.fg('muted', `→ ${shortSource(String(d.textFile ?? d.dir ?? ''))}`)}`,
      ];
      if (options.expanded) {
        if (pages.length) {
          for (const p of pages) {
            lines.push(
              `  ${theme.fg('muted', `p.${p.page}`)} ${theme.fg('dim', shortSource(String(p.png)))}`,
            );
          }
        }
        if (d.textPreview) {
          lines.push(`  ${theme.fg('toolOutput', clip(String(d.textPreview), 240))}`);
        }
      } else if (pages.length > 0) {
        lines.push(`  ${expandLine(pages.length, 'rendered pages', theme, false)}`);
      }
      return reuseText(`\n${lines.join('\n')}`, ctx);
    },
  },
};
