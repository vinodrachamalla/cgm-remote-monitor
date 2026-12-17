'use strict';
/* AI chat panel: admin-only, provider-switchable. History in memory only.
   Replies rendered with textContent, never as HTML. */
(function () {
  var history = [];
  var providers = [];
  var panel, logEl, inputEl, selectEl, sendBtn, mealFileEl, pendingEstimate;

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
    logEl.scrollTop = logEl.scrollHeight;
  }
  function buildPanel() {
    panel = document.createElement('section');
    panel.id = 'ns-ai-panel';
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
    close.addEventListener('click', function () { panel.hidden = true; });
    head.appendChild(title); head.appendChild(selectEl); head.appendChild(close);
    var note = document.createElement('p');
    note.className = 'ns-ai-note';
    note.textContent = 'Pattern explanations only — never insulin doses. Your CGM app remains the treatment source.';
    logEl = document.createElement('div');
    logEl.className = 'ns-ai-log';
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
  }

  function api(path, opts) {
    opts = opts || {};
    return fetch(path, { method: opts.method || 'GET',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers()),
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) { return res.json().then(function (d) {
      if (!res.ok) throw new Error(d.error || 'Request failed'); return d; }); });
  }
  function show(title, obj) { addMessage('assistant', title + '\n' + JSON.stringify(obj, null, 1)); }
  function buildTools() {
    var tools = document.createElement('div'); tools.className = 'ns-ai-tools';
    [['24h', 24], ['7d', 168], ['14d', 336]].forEach(function (w) {
      var b = document.createElement('button'); b.type = 'button'; b.textContent = 'Analyse ' + w[0];
      b.addEventListener('click', function () {
        api('/api/ai/analysis?window=' + w[1]).then(function (d) { show('Analysis ' + w[0], d); })
          .catch(function (e) { addMessage('error', e.message); });
      }); tools.appendChild(b);
    });
    var pred = document.createElement('button'); pred.type = 'button'; pred.textContent = 'Predict trend';
    pred.addEventListener('click', function () {
      api('/api/ai/prediction').then(function (d) { show('Trend projection (not for treatment)', d); })
        .catch(function (e) { addMessage('error', e.message); });
    }); tools.appendChild(pred);
    mealFileEl = document.createElement('input');
    mealFileEl.type = 'file'; mealFileEl.accept = 'image/jpeg,image/png,image/webp';
    mealFileEl.setAttribute('aria-label', 'Meal photo');
    var meal = document.createElement('button'); meal.type = 'button'; meal.textContent = 'Estimate meal carbs';
    meal.addEventListener('click', estimateMeal);
    var log = document.createElement('button'); log.type = 'button'; log.textContent = 'Confirm & log carbs';
    log.addEventListener('click', logMeal);
    tools.appendChild(mealFileEl); tools.appendChild(meal); tools.appendChild(log);
    var health = document.createElement('button'); health.type = 'button'; health.textContent = 'Health summary';
    health.addEventListener('click', function () {
      api('/api/ai/health?window=168').then(function (d) { show('Health (7d)', d); })
        .catch(function (e) { addMessage('error', e.message); });
    }); tools.appendChild(health);
    return tools;
  }
  function estimateMeal() {
    var text = inputEl.value.trim();
    var file = mealFileEl.files && mealFileEl.files[0];
    function go(imageDataUrl) {
      api('/api/ai/meal-estimate', { method: 'POST', body: {
        provider: selectEl.value, text: text, imageDataUrl: imageDataUrl } })
        .then(function (d) { pendingEstimate = d.estimate;
          show('Carb estimate — edit by typing corrected grams, then Confirm & log', d.estimate); })
        .catch(function (e) { addMessage('error', e.message); });
    }
    if (file) {
      if (file.size > 4 * 1024 * 1024) { addMessage('error', 'Photo too large (max 4MB)'); return; }
      var reader = new FileReader();
      reader.onload = function () { go(reader.result); };
      reader.readAsDataURL(file);
    } else if (text) { go(null); }
    else addMessage('error', 'Type a meal description or choose a photo first');
  }
  function logMeal() {
    var typed = parseInt(inputEl.value.trim(), 10);
    var carbs = isFinite(typed) ? typed : (pendingEstimate && pendingEstimate.carbsMid);
    if (!carbs) { addMessage('error', 'Estimate a meal or type carb grams first'); return; }
    if (!window.confirm('Log ' + carbs + 'g carbs? No insulin will be logged.')) return;
    api('/api/ai/meal-log', { method: 'POST', body: { confirmed: true, carbs: carbs } })
      .then(function () { addMessage('assistant', 'Logged ' + carbs + 'g carbs. No insulin logged.'); pendingEstimate = null; })
      .catch(function (e) { addMessage('error', e.message); });
  }
  function send() {
    var text = inputEl.value.trim();
    if (!text || sendBtn.disabled) return;
    inputEl.value = '';
    history.push({ role: 'user', content: text });
    addMessage('user', text);
    sendBtn.disabled = true;
    fetch('/api/ai/chat', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers()),
      body: JSON.stringify({ provider: selectEl.value, messages: history.slice(-10) })
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Request failed');
        return data;
      });
    }).then(function (data) {
      history.push({ role: 'assistant', content: data.reply });
      addMessage('assistant', data.reply);
    }).catch(function (err) {
      addMessage('error', err.message);
    }).finally(function () { sendBtn.disabled = false; inputEl.focus(); });
  }
  function showSetup() {
    var box = document.createElement('div');
    box.className = 'ns-ai-setup';
    box.textContent = 'AI is not set up yet. Add an OpenAI or Anthropic API key in ' +
      'Northflank service variables (OPENAI_API_KEY or ANTHROPIC_API_KEY), set ' +
      'AI_CHAT_ENABLED=true, then restart the service. Analysis, prediction, meal ' +
      'photo and health tools will appear here. Pattern explanations only — never insulin doses.';
    logEl.appendChild(box);
    selectEl.hidden = true;
    sendBtn.disabled = true;
    inputEl.disabled = true;
    inputEl.placeholder = 'AI setup needed — see above';
  }
  function init() {
    if (!isAdmin()) return;
    if (document.getElementById('aiChatFab')) return;
    buildPanel();
    /* Floating button: always visible above content. The toolbar button was
       squeezed out on phones (title truncated to "N.", AI invisible). */
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'aiChatFab';
    btn.setAttribute('aria-label', 'AI chat');
    btn.setAttribute('aria-expanded', 'false');
    btn.textContent = 'AI Chat';
    btn.addEventListener('click', function () {
      panel.hidden = !panel.hidden;
      btn.setAttribute('aria-expanded', String(!panel.hidden));
      if (!panel.hidden && !inputEl.disabled) inputEl.focus();
    });
    document.body.appendChild(btn);
    fetch('/api/ai/providers', { headers: headers() })
      .then(function (res) { if (!res.ok) throw new Error('disabled'); return res.json(); })
      .then(function (data) {
        providers = data.providers || [];
        if (!providers.length) { showSetup(); return; }
        providers.forEach(function (p) {
          var opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.label;
          selectEl.appendChild(opt);
        });
        selectEl.value = data.defaultProvider || providers[0].id;
        selectEl.hidden = providers.length < 2;
      })
      .catch(function () { showSetup(); });
  }
  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    if (isAdmin() || tries > 40) { clearInterval(timer); init(); }
  }, 500);
})();
