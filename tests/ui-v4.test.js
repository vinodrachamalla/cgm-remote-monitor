'use strict';

/* Static UI v4 assertions: viewport, drawer close buttons, cache-bust,
   dialog clamps and AI setup-state disabling. No server needed. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('ui v4', function () {
  const pages = [
    'views/index.html',
    'views/profileindex.html',
    'views/foodindex.html',
    'views/adminindex.html',
    'views/reportindex.html',
    'views/error.html',
    'views/frame.html'
  ];

  it('every page has a viewport without zoom bans', function () {
    pages.forEach((page) => {
      const html = read(page);
      assert(/<meta name="viewport" content="width=device-width, initial-scale=1/.test(html), page);
      assert(!/user-scalable=0|maximum-scale/.test(html), page + ' bans zoom');
    });
  });

  it('sub-pages link the shared modern-pages stylesheet', function () {
    [
      'views/profileindex.html',
      'views/foodindex.html',
      'views/adminindex.html',
      'views/reportindex.html',
      'views/error.html',
      'views/frame.html',
      'views/clockviews/clock-config.html'
    ].forEach((page) => {
      assert(read(page).includes('/css/modern-pages.css?v=13'), page);
    });
    assert(fs.existsSync(path.join(root, 'static/css/modern-pages.css')));
  });

  it('dashboard cache-busts modern.css and ai-chat.js', function () {
    const html = read('views/index.html');
    assert(/css\/modern\.css\?v=([4-9]|[0-9]{2,})/.test(html));
    assert(/js\/ai-chat\.js\?v=([4-9]|[0-9]{2,})/.test(html));
    assert(!/\?v=3(?![0-9])/.test(html));
  });

  it('every drawer has a visible close button wired to closeDrawer', function () {
    const html = read('views/index.html');
    ['#drawer', '#treatmentDrawer', '#boluscalcDrawer', '#adminNotifiesDrawer']
      .forEach((id) => {
        assert(html.includes('class="ns-drawer-close" data-close-drawer="' + id + '"'), id);
      });
    const utils = read('lib/client/browser-utils.js');
    assert(utils.includes("'.ns-drawer-close'"));
    assert(utils.includes('closeDrawer($(this).attr(\'data-close-drawer\')'));
    // Regenerated admin-notifies content keeps its close button.
    assert(read('lib/client/adminnotifiesclient.js').includes('ns-drawer-close'));
    // Close must not submit Careportal / Bolus forms.
    assert(read('lib/client/careportal.js').includes(".not('.ns-drawer-close')"));
    assert(read('lib/client/boluscalc.js').includes(".not('.ns-drawer-close')"));
  });

  it('drawer widths, bolus table and dialog clamps are in place', function () {
    const css = read('static/css/modern.css');
    assert(css.includes('width:min(420px,100dvw)'));
    assert(css.includes('width:min(520px,100dvw)'));
    assert(css.includes('height:100dvh'));
    assert(css.includes('#boluscalcDrawer table{width:100%;table-layout:fixed'));
    assert(css.includes('.dropdown-menu{font-size:16px'));
    assert(!css.includes('font-size: 200%'));
    const bolus = read('lib/client/boluscalc.js');
    assert(bolus.includes('Math.min(640, Math.max(280, window.innerWidth - 24))'));
    assert(bolus.includes('window.innerHeight - 24'));
    const auth = read('lib/client/hashauth.js');
    assert(auth.includes('Math.min(400, Math.max(260, clientWidth - 24))'));
    assert(auth.includes('font-size:16px'));
  });

  it('ai panel disables all tools until configured, with timeout', function () {
    const js = read('static/js/ai-chat.js');
    assert(js.includes('refreshControls'));
    assert(js.includes('configured && !inFlight'));
    assert(js.includes('AbortController'));
    assert(js.includes('75000'));
    assert(js.includes("ev.key === 'Escape'"));
    assert(js.includes("setAttribute('aria-expanded', 'false')"));
    assert(js.includes('typeof data.reply'));
    assert(js.includes('tries > 120'));
  });

  it('clock error and config fit small screens', function () {
    assert(read('views/clockviews/clock-shared.css').includes('font-size: 25vmin'));
    assert(read('views/clockviews/clock-config.css')
      .includes('width: min(250px, calc(100dvw - 20px))'));
  });
});
