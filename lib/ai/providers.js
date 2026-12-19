'use strict';

// Provider adapters. Keys come only from server env vars and are used only in
// server-side request headers; they are never returned to the browser.
function configuredProviders(env) {
  const providers = [];
  if (env.GROQ_API_KEY) {
    providers.push({ id: 'groq', label: 'Groq', model: env.GROQ_MODEL || 'openai/gpt-oss-120b' });
  }
  if (env.OPENAI_API_KEY) {
    providers.push({ id: 'openai', label: 'OpenAI', model: env.OPENAI_MODEL || 'gpt-4o-mini' });
  }
  if (env.ANTHROPIC_API_KEY) {
    providers.push({ id: 'anthropic', label: 'Anthropic', model: env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest' });
  }
  return providers;
}

function defaultProvider(env, providers) {
  const wanted = (env.AI_DEFAULT_PROVIDER || '').toLowerCase();
  const found = providers.find((p) => p.id === wanted);
  return found ? found.id : (providers[0] && providers[0].id) || null;
}

function openAiMessages(messages) {
  return messages.map((m) => m.image
    ? { role: m.role, content: [{ type: 'text', text: m.content || 'Estimate carbs in this meal.' },
        { type: 'image_url', image_url: { url: 'data:' + m.image.mediaType + ';base64,' + m.image.base64 } }] }
    : { role: m.role, content: m.content });
}
function anthropicMessages(messages) {
  return messages.map((m) => m.image
    ? { role: m.role, content: [
        { type: 'image', source: { type: 'base64', media_type: m.image.mediaType, data: m.image.base64 } },
        { type: 'text', text: m.content || 'Estimate carbs in this meal.' }] }
    : { role: m.role, content: m.content });
}
async function callProvider(providerId, opts) {
  const { env, system, messages, maxTokens } = opts;
  const fetchFn = opts.fetchFn || global.fetch;
  const timeoutMs = opts.timeoutMs || 30000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (providerId === 'groq') {
      const model = env.GROQ_MODEL || 'openai/gpt-oss-120b';
      const res = await fetchFn('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.GROQ_API_KEY },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'system', content: system }].concat(
            messages.map((m) => ({ role: m.role, content: m.content || 'Estimate carbs in this meal from the description.' })))
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error('Groq request failed (' + res.status + ')');
      const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!text) throw new Error('Groq returned no text');
      return { text, model: data.model || model };
    }
    if (providerId === 'openai') {
      const res = await fetchFn('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.OPENAI_API_KEY },
        body: JSON.stringify({
          model: env.OPENAI_MODEL || 'gpt-4o-mini',
          max_tokens: maxTokens,
          messages: [{ role: 'system', content: system }].concat(openAiMessages(messages))
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error('OpenAI request failed (' + res.status + ')');
      const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!text) throw new Error('OpenAI returned no text');
      return { text, model: data.model || env.OPENAI_MODEL || 'gpt-4o-mini' };
    }
    if (providerId === 'anthropic') {
      const res = await fetchFn('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest',
          max_tokens: maxTokens,
          system,
          messages: anthropicMessages(messages)
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error('Anthropic request failed (' + res.status + ')');
      const text = Array.isArray(data.content)
        ? data.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
        : '';
      if (!text) throw new Error('Anthropic returned no text');
      return { text, model: data.model || env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest' };
    }
    throw new Error('Unknown provider: ' + providerId);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { configuredProviders, defaultProvider, callProvider };
