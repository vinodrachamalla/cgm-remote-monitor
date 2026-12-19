'use strict';
/* AI chat panel: admin-only, provider-switchable. History in memory only.
   Replies rendered with textContent, never as HTML. Disabled by default:
   every control stays disabled until a provider is confirmed configured. */
(function () {
  var history = [];
  var providers = [];
  var configured = false;
  var inFlight = false;
  var toolControls = [];
  var panel, logEl, inputEl, selectEl, sendBtn, mealFileEl, fabBtn, pendingEstimate;

  /* Drawer Close buttons: handled here too (cache-busted script) because
     the webpack bundle carrying the same handler can be service-worker
     cached stale on phones. Vanilla JS, no jQuery dependency. */
  document.addEventListener('click', function (event) {
    var btn = event.target && event.target.closest ? event.target.closest('.ns-drawer-close') : null;
    if (!btn) return;
    event.preventDefault();
    var sel = btn.getAttribute('data-close-drawer');
    var drawer = sel ? document.querySelector(sel) : btn.closest('.drawer, #drawer, #treatmentDrawer, #boluscalcDrawer, #adminNotifiesDrawer');
    if (drawer) { drawer.style.display = 'none'; drawer.style.right = '-560px'; }
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    ['#drawer', '#treatmentDrawer', '#boluscalcDrawer', '#adminNotifiesDrawer'].forEach(function (sel) {
      var d = document.querySelector(sel);
      if (d && d.style.display === 'block') { d.style.display = 'none'; d.style.right = '-560px'; }
    });
  });

  function headers() {
    try {
      var client = window.Nightscout && window.Nightscout.client;
      if (client && client.headers) return client.headers();
    } catch (e) { /* fall through */ }
    var hash = null;
    try { hash = JSON.parse(localStorage.getItem('apisecrethash')); } catch (e) { hash = localStorage.getItem('apisecrethash'); }
    return hash ? { 'api-secret': hash } : {};
  }
  function isAdmin() {
    var client = window.Nightscout && window.Nightscout.client;
    return Boolean(client && client.hashauth && client.hashauth.isAdmin);
  }
  function addMessage(role, text) {
    var div = document.createElement('div');
    div.className = 'ns-ai-msg ns-ai-' + role;
    div.textContent = text;
    logEl.appendChild(div);
    // After layout, so the last line is never left obscured below the fold.
    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(function () { logEl.scrollTop = logEl.scrollHeight; });
    } else {
      logEl.scrollTop = logEl.scrollHeight;
    }
  }
  function setControlsEnabled(enabled) {
    toolControls.forEach(function (el) { el.disabled = !enabled; });
    if (sendBtn) sendBtn.disabled = !enabled;
    if (inputEl) inputEl.disabled = !enabled;
    if (selectEl) selectEl.disabled = !enabled;
  }
  function refreshControls() { setControlsEnabled(configured && !inFlight); }
  /* Run one request at a time; controls disabled while in flight. */
  function busy(work) {
    if (inFlight || !configured) return;
    inFlight = true;
    refreshControls();
    var done = function () { inFlight = false; refreshControls(); };
    try {
      var result = work();
      if (result && result.then) result.then(done, done);
      else done();
    } catch (e) {
      done();
      addMessage('error', e.message || 'Request failed');
    }
  }
  function closePanel() {
    panel.hidden = true;
    if (fabBtn) {
      fabBtn.setAttribute('aria-expanded', 'false');
      fabBtn.focus();
    }
  }
  function buildPanel() {
    panel = document.createElement('section');
    panel.id = 'ns-ai-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'AI chat');
    panel.hidden = true;
    var head = document.createElement('div');
    head.className = 'ns-ai-head';
    var title = document.createElement('strong');
    title.textContent = 'AI assistant';
    selectEl = document.createElement('select');
    selectEl.setAttribute('aria-label', 'AI provider');
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.addEventListener('click', closePanel);
    head.appendChild(title); head.appendChild(selectEl); head.appendChild(close);
    var note = document.createElement('p');
    note.className = 'ns-ai-note';
    note.textContent = 'Pattern explanations only — never insulin doses. Your CGM app remains the treatment source.';
    logEl = document.createElement('div');
    logEl.className = 'ns-ai-log';
    logEl.setAttribute('aria-live', 'polite');
    var form = document.createElement('div');
    form.className = 'ns-ai-form';
    inputEl = document.createElement('textarea');
    inputEl.rows = 2;
    inputEl.placeholder = 'Ask patterns, or type a meal / carb grams…';
    inputEl.setAttribute('aria-label', 'Message');
    sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.textContent = 'Send';
    sendBtn.addEventListener('click', send);
    inputEl.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); }
    });
    form.appendChild(inputEl); form.appendChild(sendBtn);
    panel.appendChild(head); panel.appendChild(note); panel.appendChild(buildTools()); panel.appendChild(logEl); panel.appendChild(form);
    document.body.appendChild(panel);
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && panel && !panel.hidden) closePanel();
    });
    refreshControls();
  }

  /* JSON API with a ~35s timeout; non-JSON error bodies are reported
     plainly instead of throwing a parse error at the user. */
  function api(path, opts) {
    opts = opts || {};
    var controller = window.AbortController ? new window.AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 35000) : null;
    function clear() { if (timer) clearTimeout(timer); }
    return fetch(path, { method: opts.method || 'GET',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers()),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.text().then(function (text) {
        clear();
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!res.ok) {
          throw new Error((data && data.error) || ('Request failed (' + res.status + ')'));
        }
        if (data === null) throw new Error('Unexpected response from server');
        return data;
      });
    }).catch(function (err) {
      clear();
      if (err && err.name === 'AbortError') {
        throw new Error('Request timed out — please try again');
      }
      throw err;
    });
  }
  function show(title, obj) { addMessage('assistant', title + '\n' + JSON.stringify(obj, null, 1)); }
  function toolButton(label, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', onClick);
    toolControls.push(b);
    return b;
  }
  function buildTools() {
    var tools = document.createElement('div'); tools.className = 'ns-ai-tools';
    [['24h', 24], ['7d', 168], ['14d', 336]].forEach(function (w) {
      tools.appendChild(toolButton('Analyse ' + w[0], function () {
        busy(function () {
          return api('/api/ai/analysis?window=' + w[1])
            .then(function (d) { show('Analysis ' + w[0], d); })
            .catch(function (e) { addMessage('error', e.message); });
        });
      }));
    });
    tools.appendChild(toolButton('Predict trend', function () {
      busy(function () {
        return api('/api/ai/prediction')
          .then(function (d) { show('Trend projection (not for treatment)', d); })
          .catch(function (e) { addMessage('error', e.message); });
      });
    }));
    mealFileEl = document.createElement('input');
    mealFileEl.type = 'file'; mealFileEl.accept = 'image/jpeg,image/png,image/webp';
    mealFileEl.setAttribute('aria-label', 'Meal photo');
    toolControls.push(mealFileEl);
    tools.appendChild(mealFileEl);
    tools.appendChild(toolButton('Estimate meal carbs', estimateMeal));
    tools.appendChild(toolButton('Confirm & log carbs', logMeal));
    tools.appendChild(toolButton('Health summary', function () {
      busy(function () {
        return api('/api/ai/health?window=168')
          .then(function (d) { show('Health (7d)', d); })
          .catch(function (e) { addMessage('error', e.message); });
      });
    }));
    return tools;
  }
  function estimateMeal() {
    var text = inputEl.value.trim();
    var file = mealFileEl.files && mealFileEl.files[0];
    if (file && file.size > 4 * 1024 * 1024) { addMessage('error', 'Photo too large (max 4MB)'); return; }
    if (!file && !text) { addMessage('error', 'Type a meal description or choose a photo first'); return; }
    busy(function () {
      return new Promise(function (resolve) {
        function go(imageDataUrl) {
          api('/api/ai/meal-estimate', { method: 'POST', body: {
            provider: selectEl.value, text: text, imageDataUrl: imageDataUrl } })
            .then(function (d) { pendingEstimate = d.estimate;
              show('Carb estimate — edit by typing corrected grams, then Confirm & log', d.estimate); })
            .catch(function (e) { addMessage('error', e.message); })
            .then(resolve, resolve);
        }
        if (file) {
          var reader = new FileReader();
          reader.onload = function () { go(reader.result); };
          reader.onerror = function () { addMessage('error', 'Could not read that photo'); resolve(); };
          reader.readAsDataURL(file);
        } else { go(null); }
      });
    });
  }
  function logMeal() {
    var typed = parseInt(inputEl.value.trim(), 10);
    var carbs = isFinite(typed) ? typed : (pendingEstimate && pendingEstimate.carbsMid);
    if (!carbs) { addMessage('error', 'Estimate a meal or type carb grams first'); return; }
    if (!window.confirm('Log ' + carbs + 'g carbs? No insulin will be logged.')) return;
    busy(function () {
      return api('/api/ai/meal-log', { method: 'POST', body: { confirmed: true, carbs: carbs } })
        .then(function () { addMessage('assistant', 'Logged ' + carbs + 'g carbs. No insulin logged.'); pendingEstimate = null; })
        .catch(function (e) { addMessage('error', e.message); });
    });
  }
  function send() {
    var text = inputEl.value.trim();
    if (!text || inFlight || !configured) return;
    inputEl.value = '';
    addMessage('user', text);
    var messages = history.concat([{ role: 'user', content: text }]).slice(-10);
    busy(function () {
      return api('/api/ai/chat', { method: 'POST',
        body: { provider: selectEl.value, messages: messages } })
        .then(function (data) {
          var reply = data && typeof data.reply === 'string' ? data.reply.trim() : '';
          if (!reply) throw new Error('AI returned an empty reply — please try again');
          history.push({ role: 'user', content: text });
          history.push({ role: 'assistant', content: reply });
          addMessage('assistant', reply);
        })
        .catch(function (err) { addMessage('error', err.message); })
        .then(function () { if (!inputEl.disabled) inputEl.focus(); });
    });
  }
  function showSetup() {
    configured = false;
    refreshControls();
    var box = document.createElement('div');
    box.className = 'ns-ai-setup';
    box.textContent = 'AI is not set up yet. Add a Groq, OpenAI or Anthropic API key in ' +
      'Northflank service variables (GROQ_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY), set ' +
      'AI_CHAT_ENABLED=true, then restart the service. Analysis, prediction, meal ' +
      'photo and health tools will appear here. Pattern explanations only — never insulin doses.';
    logEl.appendChild(box);
    selectEl.hidden = true;
    inputEl.placeholder = 'AI setup needed — see above';
  }
  function init() {
    if (!isAdmin()) return;
    if (document.getElementById('aiChatFab')) return;
    buildPanel();
    /* Floating button: always visible above content. The toolbar button was
       squeezed out on phones (title truncated to "N.", AI invisible). */
    fabBtn = document.createElement('button');
    fabBtn.type = 'button';
    fabBtn.id = 'aiChatFab';
    fabBtn.setAttribute('aria-label', 'AI chat');
    fabBtn.setAttribute('aria-expanded', 'false');
    fabBtn.textContent = 'AI Chat';
    fabBtn.addEventListener('click', function () {
      if (panel.hidden) {
        panel.hidden = false;
        fabBtn.setAttribute('aria-expanded', 'true');
        if (!inputEl.disabled) inputEl.focus();
      } else {
        closePanel();
      }
    });
    document.body.appendChild(fabBtn);
    api('/api/ai/providers')
      .then(function (data) {
        providers = (data && data.providers) || [];
        if (!providers.length) { showSetup(); return; }
        providers.forEach(function (p) {
          var opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.label;
          selectEl.appendChild(opt);
        });
        selectEl.value = data.defaultProvider || providers[0].id;
        selectEl.hidden = providers.length < 2;
        configured = true;
        refreshControls();
      })
      .catch(function () { showSetup(); });
  }
  /* Admin auth can land well after page load; wait up to ~60s for it. */
  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    if (isAdmin() || tries > 120) { clearInterval(timer); init(); }
  }, 500);
})();
