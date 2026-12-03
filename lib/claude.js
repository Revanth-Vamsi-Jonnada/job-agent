// Minimal Claude API client with no SDK: a forced tool call for structured answers (CV parsing)
// and a streamed text call (CV and cover letter tailoring).
const API = 'https://api.anthropic.com/v1/messages';

class AiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Maps an API failure to a message that is safe to show a visitor (no keys, no raw upstream text).
async function failure(res) {
  const s = res.status;
  if (s === 401 || s === 403) return new AiError(502, 'The AI key was rejected. Check ANTHROPIC_API_KEY on the server.');
  if (s === 429 || s === 529) return new AiError(503, 'The AI is busy right now. Try again in a minute.');
  return new AiError(502, `The AI request failed (${s}).`);
}

function createClaude({ apiKey, baseUrl = API, fetchImpl = fetch, parseModel = 'claude-haiku-5-5', tailorModel = 'claude-haiku-5-5' }) {
  const headers = { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };

  async function post(body, signal) {
    const res = await fetchImpl(baseUrl, { method: 'POST', headers, body: JSON.stringify(body), signal });
    if (!res.ok) throw await failure(res);
    return res;
  }

  // The model must answer through `tool`, so the result is an object that matches tool.input_schema.
  async function extract({ system, content, tool, maxTokens = 4000, signal }) {
    const res = await post({ model: parseModel, max_tokens: maxTokens, system, tools: [tool], tool_choice: { type: 'tool', name: tool.name }, messages: [{ role: 'user', content }] }, signal);
    const block = ((await res.json()).content || []).find(b => b.type === 'tool_use');
    if (!block) throw new AiError(502, 'The AI did not return a structured answer.');
    return block.input;
  }

  // Yields text as it is written. `system` may be an array of blocks; give the stable part (the CV) a cache_control.
  async function* stream({ system, user, maxTokens = 2000, signal }) {
    const res = await post({ model: tailorModel, max_tokens: maxTokens, stream: true, system, messages: [{ role: 'user', content: user }] }, signal);
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let end;
      while ((end = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, end);
        buf = buf.slice(end + 2);
        const line = block.split('\n').find(l => l.startsWith('data:'));
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line.slice(5)); } catch { continue; }
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') yield ev.delta.text;
        else if (ev.type === 'error') throw new AiError(502, 'The AI stopped early. Try again.');
      }
    }
  }

  return { extract, stream, models: { parseModel, tailorModel } };
}

module.exports = { createClaude, AiError };
