// What a CSP violation report is allowed to write to the log.
//
// A report carries `document-uri` and `blocked-uri` in full. On this app those URLs hold join codes,
// share slugs and recovery tokens, so a report logged verbatim copies live credentials into a log
// file nobody treats as secret. Only the blocked ORIGIN and the document PATH are ever written.

/** Origin only — drops path, query and any token living in either. */
export const originOf = (u: unknown): string => {
  const raw = String(u ?? '').trim();
  if (!raw || raw.startsWith('data:') || raw.startsWith('blob:')) return raw.slice(0, 16);
  try { return new URL(raw).origin; } catch { return raw.slice(0, 40); }
};

/** The log lines for one POST body: at most five reports, in either shape browsers send. */
export function cspReportLines(body: unknown, contentType: string | undefined): string[] {
  // Two shapes: the old `{"csp-report": {...}}` and the Reporting API's `[{ body: {...} }]`.
  const b = body as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
  const reports = Array.isArray(b)
    ? b.map((r) => (r?.body ?? r) as Record<string, unknown>)
    : [((b?.['csp-report'] ?? b) as Record<string, unknown>)];
  const lines: string[] = [];
  for (const r of reports.slice(0, 5)) {
    if (!r || typeof r !== 'object') continue;
    const directive = String(r.effectiveDirective ?? r['effective-directive'] ??
                             r.violatedDirective ?? r['violated-directive'] ?? '?').slice(0, 40);
    const blocked = originOf(r.blockedURL ?? r['blocked-uri']);
    let docPath = '?';
    try { docPath = new URL(String(r.documentURL ?? r['document-uri'] ?? '')).pathname.slice(0, 60); }
    catch { /* leave it unknown rather than log a half-parsed URL */ }
    // A report with none of the fields above used to log as "[csp] ? blocked= on=?" — 120 of 306
    // lines over three days in December 2026, saying nothing about what they were. Say what SHAPE
    // arrived instead: the report's own `type` and the NAMES of its keys, never their values (a
    // value can be a URL carrying a join code). That is enough to teach this parser the shape.
    if (directive === '?' && !blocked && docPath === '?') {
      const outer = (Array.isArray(b) ? b[0] : b) as Record<string, unknown> | undefined;
      const kind = String(outer?.type ?? '-').replace(/[^\w-]/g, '').slice(0, 30) || '-';
      const keys = (o: unknown) => (o && typeof o === 'object' ? Object.keys(o) : [])
        .map((k) => k.replace(/[^\w-]/g, '').slice(0, 24)).slice(0, 12).join(',') || '-';
      const ct = String(contentType ?? '-').split(';')[0].replace(/[^\w/+.-]/g, '').slice(0, 40);
      lines.push(`[csp] unreadable type=${kind} ct=${ct} keys=${keys(outer)} body=${keys(r)}`);
      continue;
    }
    lines.push(`[csp] ${directive} blocked=${blocked} on=${docPath}`);
  }
  return lines;
}
