// CSP violation reporting — and, more to the point, what it refuses to write down.
//
// A CSP report carries `document-uri` and `blocked-uri` in full. On this app those URLs hold join
// codes, share slugs and recovery tokens, so a handler that logs a report verbatim copies live
// credentials into a log file nobody treats as secret. That is the failure these tests exist for:
// the feature working is easy to notice, the leak is not.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cspReportLines } from '../csp-report';

const SRC = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
// Searched FROM the handler, not from the top of the file: `app.use('/api', apiBackstop)` also
// appears in a comment further up, so a plain indexOf finds that one and the slice runs backwards
// — producing an empty string that every assertion below then "fails" against for the wrong reason.
const START = SRC.indexOf("app.post('/api/csp-report'");
const handler = SRC.slice(START, SRC.indexOf("app.use('/api', guestUploads.identify, apiBackstop", START));
// If either marker ever moves, say so here rather than letting every test fail as a mystery.
if (START < 0 || !handler) throw new Error('csp-report handler not found in index.ts — update the markers');

describe('CSP reports', () => {
  // What reaches the log is decided by cspReportLines (csp-report.ts); these feed it the payloads
  // browsers really send and read what it would print.
  const TOKEN = 'rcv_s3cretRecoveryToken';
  const legacy = { 'csp-report': {
    'document-uri': `https://snapdini.com/e/wedding?recover=${TOKEN}`,
    'blocked-uri': `https://evil.example/collect?join=ABCD1234&t=${TOKEN}`,
    'effective-directive': 'img-src' } };
  const reportingApi = [{ type: 'csp-violation', body: {
    documentURL: `https://snapdini.com/join/ABCD1234?token=${TOKEN}`,
    blockedURL: 'https://www.googleadservices.com/pagead/conversion/123?label=x',
    effectiveDirective: 'script-src-elem' } }];

  test('logs the blocked ORIGIN and the document PATH, never a query string or token', () => {
    const [line] = cspReportLines(legacy, 'application/csp-report');
    assert.equal(line, '[csp] img-src blocked=https://evil.example on=/e/wedding');
    assert.ok(!line.includes(TOKEN) && !line.includes('ABCD1234'));
  });

  test('accepts both report shapes, because browsers disagree', () => {
    assert.deepEqual(cspReportLines(reportingApi, 'application/reports+json'),
      ['[csp] script-src-elem blocked=https://www.googleadservices.com on=/join/ABCD1234']);
  });

  test('reads at most five reports from one payload', () => {
    assert.equal(cspReportLines(Array(40).fill(reportingApi[0]), 'application/reports+json').length, 5);
  });

  test('is bounded in every direction an open endpoint can be pushed', () => {
    // Unauthenticated by necessity — browsers send it with no credentials — so the limits ARE the
    // security. A 16kb body, at most 5 reports read from one payload, and its own rate limiter.
    assert.match(handler, /limit: '64kb'/);
    // 64kb, not 16kb: the Reporting API BATCHES reports, and a batch carrying a script-sample each
    // is nothing like one report. Measured in production the day this shipped — one Chrome sent the
    // same oversized payload seven times in twenty minutes.
    //
    // And anything STILL over the cap gets 204, not 413. A 413 tells a browser to try again later,
    // so refusing an unreadable report bought a retry storm instead of quiet. This is the assertion
    // that matters: the cap can be tuned, the "never answer a report with a retryable error" cannot.
    assert.match(handler, /entity\.too\.large/);
    assert.match(handler, /entity\.too\.large.*\n?.*res\.status\(204\)\.end\(\)/);
    assert.match(handler, /cspReportLimiter/);
    assert.match(SRC, /const cspReportLimiter = rateLimit\(/);
  });

  test('answers 204 and nothing else', () => {
    // No browser reads this response; a body would only be something to probe.
    assert.match(handler, /res\.status\(204\)\.end\(\)/);
  });
});

describe('the face-matching boot line', () => {
  test('says which state it is in, loudly, in BOTH states', () => {
    // The kill switch is sound; deployment is the risk, because devel HAS the variable set and one
    // copied env file turns the feature on in production without a word. Printing in both states is
    // deliberate: a line that only appears when something is wrong is a line nobody learns to look
    // for, and its absence then proves nothing.
    const boot = SRC.slice(SRC.indexOf("console.log(process.env.MACHINE_LEARNING_URL"), SRC.indexOf('const server = app.listen'));
    assert.match(boot, /FACE MATCHING IS LIVE/);
    assert.match(boot, /inert/);
    // Pins WHAT gates the feature, not merely that it is on. This assertion used to require the
    // line to name an internal document; that document should never have been in a public repo, so
    // the test was holding a leak in place. The obligation is the thing worth asserting.
    assert.match(boot, /privacy review is signed off/);
  });
});

describe('an unreadable CSP report', () => {
  // 120 of 306 reports in three days logged as "? blocked= on=?". The replacement line names the
  // report type, content type and key NAMES so the shape can be learned — and no value, since any
  // value may be a URL holding a join code.
  test('logs its shape — type, content type, key names — and none of its values', () => {
    const odd = [{ type: 'intervention', url: 'https://snapdini.com/e/x?recover=rcv_SECRET', body: { message: 'https://snapdini.com/join/ABCD1234', sourceFile: 'a.js' } }];
    const lines = cspReportLines(odd, 'application/reports+json; charset=utf-8');
    assert.deepEqual(lines, ['[csp] unreadable type=intervention ct=application/reports+json keys=type,url,body body=message,sourceFile']);
  });
  test('an empty or junk body logs a shape line rather than throwing', () => {
    assert.deepEqual(cspReportLines({}, undefined), ['[csp] unreadable type=- ct=- keys=- body=-']);
    assert.deepEqual(cspReportLines(null, 'text/plain'), []);
  });
});
