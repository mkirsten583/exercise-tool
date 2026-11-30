// Supabase Edge Function "ai": passes requests from your browser tools to the Claude (Anthropic) API.
// The API key is read from this project's secrets. It is never in a web page and is never sent to a browser.
// Secrets to add (Supabase > Edge Functions > Secrets):
//   ANTHROPIC_API_KEY   the key from console.anthropic.com
//   AI_OWNER_EMAIL      the email you sign in to the tools with: nobody else may use the relay
//                       (if it is not set, GARMIN_OWNER_EMAIL is used)
// Turn OFF "Verify JWT with legacy secret" for this function: it checks the signed-in user itself.

const AI = 'https://api.anthropic.com';
const ORIGINS = ['https://mkirsten583.github.io'];
const MAX_BYTES = 24 * 1024 * 1024;   // room for a 15 MB report once it is encoded
const MAX_TOKENS = 16000;
const WAIT_MS = 140000;               // the free plan stops a function at 150 seconds
const MODEL = /^claude-[a-z0-9.-]{1,60}$/;
const FIELDS = ['model', 'max_tokens', 'messages', 'system', 'output_config'];

const headers = (req) => {
  const o = req.headers.get('origin') || '';
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
};
const reply = (req, status, body) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers(req), 'Content-Type': 'application/json' } });
class Problem extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function checkOwner(req) {
  const owner = (Deno.env.get('AI_OWNER_EMAIL') || Deno.env.get('GARMIN_OWNER_EMAIL') || '').trim().toLowerCase();
  if (!owner) throw new Problem(500, 'setup', 'Add the AI_OWNER_EMAIL secret in Supabase.');
  const auth = req.headers.get('authorization') || '';
  const apikey = req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || '';
  const r = await fetch(Deno.env.get('SUPABASE_URL') + '/auth/v1/user', { headers: { Authorization: auth, apikey } });
  if (!r.ok) throw new Problem(401, 'signin', 'Sign in to the tool again.');
  const user = await r.json();
  if ((user.email || '').toLowerCase() !== owner) throw new Problem(403, 'owner', 'This relay only works for its owner. Check the AI_OWNER_EMAIL secret.');
}

function apiKey() {
  const key = (Deno.env.get('ANTHROPIC_API_KEY') || '').trim();
  if (!key) throw new Problem(500, 'setup', 'Add the ANTHROPIC_API_KEY secret in Supabase.');
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Problem(500, 'setup', 'The ANTHROPIC_API_KEY secret has spaces or line breaks in it. Paste the key again.');
  return key;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: headers(req) });
  try {
    if (req.method !== 'POST') throw new Problem(405, 'request', 'Not allowed.');
    await checkOwner(req);
    if (Number(req.headers.get('content-length')) > MAX_BYTES) throw new Problem(413, 'size', 'The file is too large for the AI service.');
    const text = await req.text();
    if (text.length > MAX_BYTES) throw new Problem(413, 'size', 'The file is too large for the AI service.');
    let body; try { body = JSON.parse(text); } catch { throw new Problem(400, 'request', 'Not understood.'); }
    const auth = { 'x-api-key': apiKey(), 'anthropic-version': '2023-06-01' };
    const signal = AbortSignal.timeout(WAIT_MS);

    // "check": is the key accepted and the model available? No AI request is made, so it costs nothing.
    if (body?.check) {
      const model = String(body.model || '');
      if (!MODEL.test(model)) throw new Problem(400, 'request', 'That model name is not allowed.');
      const r = await fetch(AI + '/v1/models/' + model, { headers: auth, signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return reply(req, r.status, j);
      return reply(req, 200, { ok: true, model: String(j.display_name || model) });
    }

    const ask = body?.request;
    if (!ask || typeof ask !== 'object' || !Array.isArray(ask.messages) || !ask.messages.length) throw new Problem(400, 'request', 'Not understood.');
    const extra = Object.keys(ask).find((k) => !FIELDS.includes(k));
    if (extra) throw new Problem(400, 'request', 'That setting is not allowed: ' + extra.slice(0, 20));
    if (!MODEL.test(String(ask.model || ''))) throw new Problem(400, 'request', 'That model name is not allowed.');
    if (!Number.isInteger(ask.max_tokens) || ask.max_tokens < 1 || ask.max_tokens > MAX_TOKENS) throw new Problem(400, 'request', 'The reply length asked for is not allowed.');
    const r = await fetch(AI + '/v1/messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(ask), signal });
    const out = await r.text();
    return new Response(out, { status: r.status, headers: { ...headers(req), 'Content-Type': 'application/json' } });
  } catch (e) {
    if (e instanceof Problem) return reply(req, e.status, { code: e.code, error: e.message });
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return reply(req, 504, { code: 'slow', error: 'The AI took longer than Supabase allows (150 seconds on the free plan). Try again, or ask for something shorter.' });
    console.error(e.message);
    return reply(req, 502, { code: 'ai', error: 'The relay could not reach the AI service. Try again later.' });
  }
});
