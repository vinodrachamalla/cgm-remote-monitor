'use strict';
const assert = require('assert');
const { reportStats, agpBins, validEmail, buildReportPdf, reportFilename } = require('../static/js/new-pages');
const reports = require('../lib/reports');

describe('new pages reports v15', function () {
  const entries = [];
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) {
    entries.push({ t: new Date(2026, 11, 12 + d, h).getTime(), v: 100 + h * 3 });
  }
  it('report stats TIR/mean/GMI/CV', function () {
    const s = reportStats(entries);
    assert(s.n === 168); assert(s.mean > 120 && s.mean < 150);
    assert(s.tir > 80); assert(s.gmi > 6 && s.gmi < 7.5); assert(s.cv > 0);
  });
  it('AGP bins percentiles ordered', function () {
    const bins = agpBins(entries);
    assert.strictEqual(bins.length, 24);
    bins.forEach((b) => { assert(b.p5 <= b.p25 && b.p25 <= b.p50 && b.p50 <= b.p75 && b.p75 <= b.p95); });
  });
  it('email validation', function () {
    assert(validEmail('a@b.co')); assert(!validEmail('nope')); assert(!validEmail('a@b'));
    assert(reports.validEmail('vinod@example.com'));
    assert(!reports.validEmail('a@b.co\r\nBcc: x@y.co'));
  });
  it('smtp config only from env, no hardcoded creds', function () {
    assert.strictEqual(reports.smtpConfig({}), null);
    const cfg = reports.smtpConfig({ REPORT_SMTP_HOST: 'smtp.example.com', REPORT_SMTP_FROM: 'ns@example.com' });
    assert.strictEqual(cfg.port, 587); assert.strictEqual(cfg.user, '');
  });
  it('header injection cleaned', function () {
    assert(!reports.cleanHeader('x\r\nBcc: a@b.co').includes('\n'));
    assert(!reports.buildMessage({ from: 'ns@example.com' }, 'a@b.co', 's\r\nBcc: x', 'hi').includes('\r\nBcc:'));
  });
  it('builds a real downloadable PDF', function () {
    const stats = reportStats(entries);
    const bytes = buildReportPdf({ days: 7, stats, agp: agpBins(entries),
      range: '12 Dec 2026 - 19 Dec 2026', generated: '19 Dec 2026, 06:36',
      daily: [{ label: 'Sat 19 Dec 2026', stats }],
      meals: [['Total carbs logged', '100 g']] });
    const text = Buffer.from(bytes).toString('latin1');
    assert(text.startsWith('%PDF-1.4'));
    assert(text.includes('Nightscout Glucose Report'));
    assert(text.includes('Time in range 70-180'));
    assert(text.includes('Ambulatory Glucose Profile'));
    assert(text.includes('%%EOF'));
    assert.strictEqual(reportFilename(14, new Date(2026, 11, 19)),
      'nightscout-report-14d-2026-12-19.pdf');
  });
  it('routes and cache v17 present', function () {
    const fs = require('fs'), path = require('path');
    const app = fs.readFileSync(path.join(__dirname, '..', 'lib/server/app.js'), 'utf8');
    ['/new/reports', '/new/profile', '/new/careportal', '/new/settings', '/api/report']
      .forEach((r) => assert(app.includes(r), r));
    const html = fs.readFileSync(path.join(__dirname, '..', 'views/newpages.html'), 'utf8');
    assert(html.includes('new-pages.js?v=17'));
  });
});
