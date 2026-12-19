'use strict';
const assert = require('assert');
const { reportStats, agpBins, dayGroups, validEmail, buildReportPdf, reportFilename, parseDateRange, MAX_REPORT_DAYS, treatmentFingerprint, findDuplicateTreatment, markPossibleDuplicates, deleteCount, treatmentPresent, editVerified } = require('../static/js/new-pages');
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
      daily: dayGroups(entries, [{ created_at: new Date(2026, 11, 12, 8).toISOString(), insulin: 7, carbs: 80 }]),
      meals: [['Total carbs logged', '100 g']] });
    const text = Buffer.from(bytes).toString('latin1');
    assert(text.startsWith('%PDF-1.4'));
    assert(text.includes('Nightscout Glucose Report'));
    assert(text.includes('Time in range 70-180'));
    assert(text.includes('Ambulatory Glucose Profile'));
    assert(text.includes('Day-wise graphs'));
    assert(text.includes('7U') && text.includes('80g'));
    assert(text.includes('Insulin') && text.includes('Carbs'));
    assert(text.includes('%%EOF'));
    assert.strictEqual(reportFilename(14, new Date(2026, 11, 19)),
      'nightscout-report-14d-2026-12-19.pdf');
  });
  it('day groups per-day TIR/insulin/carbs', function () {
    const days = dayGroups(entries, [
      { created_at: new Date(2026, 11, 12, 8).toISOString(), insulin: 7, carbs: 80 },
      { created_at: new Date(2026, 11, 13, 13).toISOString(), insulin: 5 }]);
    assert.strictEqual(days.length, 7);
    assert(days[0].stats.tir > 0 && days[0].insulin === 7 && days[0].carbs === 80);
    assert(days[1].insulin === 5 && days[1].stats.mean > 0);
  });
  it('custom date range validation and filename', function () {
    const now = new Date(2026, 11, 19, 12);
    const r = parseDateRange('2026-12-10', '2026-12-19', now);
    assert.strictEqual(r.days, 10); assert.strictEqual(r.fromIso, '2026-12-10');
    assert.strictEqual(reportFilename(r.days, now, r),
      'nightscout-report-2026-12-10_to_2026-12-19.pdf');
    assert(parseDateRange('', '2026-12-19', now).error);
    assert(parseDateRange('2026-02-30', '2026-12-19', now).error);
    assert(parseDateRange('2026-12-19', '2026-12-10', now).error);
    assert(parseDateRange('2026-12-19', '2026-12-20', now).error);
    assert(parseDateRange('2026-01-01', '2026-12-19', now).error.includes(String(MAX_REPORT_DAYS)));
    const bytes = buildReportPdf({ days: r.days, custom: true, stats: reportStats(entries),
      agp: agpBins(entries), range: '10 Dec 2026 - 19 Dec 2026', generated: '19 Dec 2026',
      daily: dayGroups(entries, []), meals: [] });
    assert(Buffer.from(bytes).toString('latin1').includes('Custom range'));
  });
  it('routes and cache v33 present', function () {
    const fs = require('fs'), path = require('path');
    const app = fs.readFileSync(path.join(__dirname, '..', 'lib/server/app.js'), 'utf8');
    ['/new/reports', '/new/profile', '/new/careportal', '/new/settings', '/api/report']
      .forEach((r) => assert(app.includes(r), r));
    const html = fs.readFileSync(path.join(__dirname, '..', 'views/newpages.html'), 'utf8');
    assert(html.includes('new-pages.js?v=35'));
  });

  it('server PDF range parsing (preset + custom + invalid)', function () {
    const now = new Date('2026-12-19T01:00:00Z'); // 06:30 IST
    const preset = reports.parseReportRange({ days: '14', tzOffset: '-330' }, now);
    assert.strictEqual(preset.days, 14);
    assert.strictEqual(preset.fromIso, '2026-12-06');
    assert.strictEqual(preset.toIso, '2026-12-19');
    assert.strictEqual(preset.filename, 'nightscout-report-14d-2026-12-19.pdf');
    const custom = reports.parseReportRange(
      { from: '2026-12-17', to: '2026-12-18', tzOffset: '-330' }, now);
    assert.strictEqual(custom.days, 2); assert(custom.custom);
    assert.strictEqual(custom.filename, 'nightscout-report-2026-12-17_to_2026-12-18.pdf');
    // IST midnight 17 Dec = 18:30 UTC 16 Dec
    assert.strictEqual(new Date(custom.fromMs).toISOString(), '2026-12-16T18:30:00.000Z');
    assert(reports.parseReportRange({ from: '2026-12-19', to: '2026-12-18' }, now).error);
    assert(reports.parseReportRange({ from: '2026-12-19', to: '2026-12-20', tzOffset: '-330' }, now).error);
    assert(reports.parseReportRange({ days: '91' }, now).error);
    assert(reports.parseReportRange({ from: '2026-02-30', to: '2026-12-19' }, now).error);
  });
  it('server PDF generated from DB entries/treatments', async function () {
    const now = new Date('2026-12-19T01:00:00Z');
    const range = reports.parseReportRange(
      { from: '2026-12-17', to: '2026-12-18', tzOffset: '-330' }, now);
    const fakeEntries = [], fakeTreatments = [
      { created_at: '2026-12-17T02:30:00.000Z', insulin: 7, carbs: 80 }];
    for (let d = 0; d < 2; d++) for (let h = 0; h < 24; h++) {
      fakeEntries.push({ date: Date.UTC(2026, 11, 16 + d, 18, 30) + h * 3600000, sgv: 100 + h * 3 });
    }
    const ctx = {
      entries: { list: (q, cb) => cb(null, fakeEntries) },
      treatments: { list: (q, cb) => cb(null, fakeTreatments) }
    };
    const pdf = await reports.buildServerReportPdf(ctx, range, now);
    const text = pdf.toString('latin1');
    assert(text.startsWith('%PDF-1.4'));
    assert(text.includes('Nightscout Glucose Report'));
    assert(text.includes('Custom range'));
    assert(text.includes('Day-wise graphs'));
    assert(text.includes('7U') && text.includes('80g'));
    assert(text.includes('%%EOF'));
  });
  it('UI downloads PDF via server endpoint form, not Blob/print', function () {
    const fs = require('fs'), path = require('path');
    const js = fs.readFileSync(path.join(__dirname, '..', 'static/js/new-pages.js'), 'utf8');
    assert(js.includes("form.action = '/api/report/pdf'"));
    assert(js.includes('Open PDF') && js.includes('Share PDF'));
    assert(!js.includes('window.print()'));
    assert(!js.includes('URL.createObjectURL'));
    const srv = fs.readFileSync(path.join(__dirname, '..', 'lib/reports/index.js'), 'utf8');
    assert(srv.includes("router.get('/pdf', pdfHandler)"));
    assert(srv.includes("router.post('/pdf', pdfHandler)"));
    assert(srv.includes("'Content-Disposition'"));
    assert(srv.includes("'application/pdf'"));
  });

  it('duplicate guard: identical 9U within 2 min warns, others pass', function () {
    const now = new Date('2026-12-19T03:23:00.000Z');
    const body = { eventType: 'Meal Bolus', insulin: 9, created_at: now.toISOString() };
    const recent = [
      { eventType: 'Meal Bolus', insulin: 9, created_at: new Date(now - 30000).toISOString() },
      { eventType: 'Meal Bolus', insulin: 7, created_at: new Date(now - 30000).toISOString() },
      { eventType: 'Correction Bolus', insulin: 9, created_at: new Date(now - 30000).toISOString() },
      { eventType: 'Meal Bolus', insulin: 9, carbs: 80, created_at: new Date(now - 30000).toISOString() },
      { eventType: 'Meal Bolus', insulin: 9, created_at: new Date(now - 5 * 60000).toISOString() }
    ];
    assert.strictEqual(findDuplicateTreatment(body, recent), recent[0]);
    assert.strictEqual(findDuplicateTreatment(body, recent.slice(1)), null);
    assert.strictEqual(findDuplicateTreatment(body, []), null);
    assert.strictEqual(treatmentFingerprint({ eventType: 'Meal Bolus', insulin: '9.0' }),
      treatmentFingerprint(body));
    const marked = markPossibleDuplicates([recent[0],
      { eventType: 'Meal Bolus', insulin: 9, created_at: now.toISOString() }, recent[1]]);
    assert(marked[0].possibleDuplicate && marked[1].possibleDuplicate);
    assert(!marked[2].possibleDuplicate);
  });
  it('careportal submit guard, idempotency, treatments edit/delete modal', function () {
    const fs = require('fs'), path = require('path');
    const js = fs.readFileSync(path.join(__dirname, '..', 'static/js/new-pages.js'), 'utf8');
    assert(js.includes('if (submitting) return; // double-tap guard'));
    assert(js.includes('btn.disabled = on'));
    assert(js.includes('body.identifier = pendingId'));
    assert(js.includes('Possible duplicate') && js.includes('Save anyway'));
    assert(js.includes('Recent treatments'));
    assert(js.includes("method: 'DELETE'") && js.includes('/api/v1/treatments/'));
    assert(js.includes("method: 'PUT'") && js.includes('Edit treatment'));
    assert(js.includes('showModal') && !js.includes('window.confirm') && !js.includes('confirm('));
    const css = fs.readFileSync(path.join(__dirname, '..', 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('.modal') && css.includes('.dup-badge'));
  });

  it('delete/edit false-success guards', function () {
    assert.strictEqual(deleteCount({ deletedCount: 0 }), 0);
    assert.strictEqual(deleteCount({ n: 1 }), 1);
    assert.strictEqual(deleteCount({}), null);
    assert(treatmentPresent([{ _id: 'a' }], 'a'));
    assert(!treatmentPresent([{ _id: 'b' }], 'a'));
    const rec = { _id: 'a', eventType: 'Meal Bolus', insulin: 9, carbs: 90, notes: 'x' };
    assert(editVerified([rec], rec));
    assert(!editVerified([{ ...rec, insulin: 0 }], rec));
    assert(!editVerified([], rec));
    const fs = require('fs'), path = require('path');
    const js = fs.readFileSync(path.join(__dirname, '..', 'static/js/new-pages.js'), 'utf8');
    assert(js.includes('server removed 0 records - not deleted'));
    assert(js.includes('still present after refresh - not deleted'));
    assert(js.includes('change not verified after refresh - not saved'));
    assert(js.includes('not authorised (HTTP '));
    assert(js.indexOf('Deleted ✓') > js.indexOf('treatmentPresent(list, t._id)'));
  });

  it('reports page: no day-wise graph cards, PDF keeps day-wise graphs', function () {
    const fs = require('fs'), path = require('path');
    const js = fs.readFileSync(path.join(__dirname, '..', 'static/js/new-pages.js'), 'utf8');
    assert(js.includes('Daily summary'));
    assert(js.includes('Day-wise graphs for each day are included in the PDF.'));
    assert(js.includes('daily-table'));
    assert(!js.includes('day-graph') && !js.includes('drawDayGraphs') && !js.includes('day-card'));
    assert(js.includes("'Day-wise graphs'")); // PDF builder still emits day-wise pages
    const css = fs.readFileSync(path.join(__dirname, '..', 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('.daily-table') && !css.includes('.day-graph'));
  });
});
