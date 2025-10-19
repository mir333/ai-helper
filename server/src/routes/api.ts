import { Router, Request, Response } from 'express';
import axios from "axios";

const router = Router();

// Base URL of your ride-service API
const RIDE_API_BASE_URL = "http://localhost:3300";
const MODEL = "gemma3:1b";

// Candidates for the OpenAPI definition URL.
// The first entry prefers the user's provided docs URL; others are common JSON endpoints.
const OPENAPI_CANDIDATES: string = "http://localhost:3300/openapi.json";

// Load and cache OpenAPI spec dynamically
let openapi: any = null;

async function fetchJson(url: string) {
  const resp = await axios.get(url, { headers: { Accept: "application/json" } });
  // Some servers may still return JSON with text/plain
  if (typeof resp.data === "object") return resp.data;
  try { return JSON.parse(resp.data); } catch { return null; }
}

async function loadOpenApiSpec(force = false) {
  if (openapi && !force) return openapi;
  let lastErr: unknown = null;
    try {
      const data = await fetchJson(OPENAPI_CANDIDATES);
      if (data && (data.openapi || data.swagger || data.paths)) {
        openapi = data;
        console.log(`📜 OpenAPI spec loaded from ${OPENAPI_CANDIDATES}`);
        return openapi;
      }
    } catch (e) {
      lastErr = e;
    }
  console.error("Failed to load OpenAPI spec from candidates", OPENAPI_CANDIDATES, lastErr);
  throw new Error("Unable to load OpenAPI specification from configured endpoints.");
}

function summarizeOpenAPI(openapi: any) {
  let summary = `Available API endpoints:\n`;
  for (const [path, methods] of Object.entries(openapi.paths || {})) {
    for (const [method, details] of Object.entries(methods)) {
      summary += `- ${method.toUpperCase()} ${path}\n    Summary: ${details.summary || ""}\n`;
      const schema = details.requestBody?.content?.["application/json"]?.schema?.properties;
      if (schema) {
        summary += `    JSON body fields: ${Object.keys(schema).join(", ")}\n`;
      }
    }
  }
  return summary;
}

function extractJson(text: string): any | null {
  if (!text) return null;
  // Strip Markdown code fences if present
  const fenced = text.match(/```(?:json)?\n([\s\S]*?)\n```/i);
  const candidate = fenced ? fenced[1] : text;
  // Find first JSON object in the text
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    const slice = candidate.slice(start, end + 1);
    try { return JSON.parse(slice); } catch {}
  }
  try { return JSON.parse(candidate); } catch { return null; }
}

// Normalize reservation parameters to expected types and formats
function normalizeReservationParams(input: any): { params: any; followUp?: string } {
  const params = { ...(input || {}) };
  // Coerce partySize to number if it's a numeric string
  if (typeof params.partySize === 'string' && /^\d+$/.test(params.partySize)) {
    params.partySize = parseInt(params.partySize, 10);
  }

  // Handle date/time composition
  if (typeof params.date === 'string') {
    if (typeof params.time === 'string' && params.time.trim()) {
      const time = params.time.trim();
      delete params.time; // schema does not include separate time field
      const dt = `${params.date}T${time}`;
      const dtZ = /Z$/i.test(dt) ? dt : `${dt}Z`;
      if (!isNaN(Date.parse(dtZ))) {
        params.date = new Date(dtZ).toISOString();
      } else {
        return { params, followUp: 'The provided date/time is invalid. Please provide time as HH:MM or HH:MM:SS and a valid date, e.g. 2025-10-20 and 15:00:00.' };
      }
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(params.date)) {
      // Date only without time: ask for time instead of guessing
      return { params, followUp: 'Please provide a time (HH:MM or HH:MM:SS) so I can build an ISO 8601 UTC date-time (with Z).' };
    } else if (!/Z$/i.test(params.date) && !isNaN(Date.parse(params.date))) {
      // If parseable but lacks Z, convert to ISO (UTC) explicitly
      params.date = new Date(params.date).toISOString();
    }
  }

  return { params };
}

// Simple heuristic to detect reservation-related queries
function isReservationQuery(text: string): boolean {
  const t = (text || '').toLowerCase();
  return [
    'reservation', 'reservations', 'reserve', 'book', 'booking',
    'table', 'party size', 'party', 'date', 'time'
  ].some(k => t.includes(k));
}

// Detect queries that indicate loading/listing existing reservation data
function isDataLoadQuery(text: string): boolean {
  const t = (text || '').toLowerCase();
  const verbs = ['load', 'list', 'show', 'fetch', 'get', 'display'];
  const noun = ['reservation', 'reservations'];
  const hasVerb = verbs.some(v => t.includes(v));
  const hasNoun = noun.some(n => t.includes(n));
  // Also capture terse commands like just "reservations" or "list"
  return (hasVerb && hasNoun) || t.trim() === 'reservations' || t.trim() === 'list reservations';
}

// ---------- Conversation memory (in-memory store) ----------
type ChatMsg = { role: 'system'|'user'|'assistant'; content: string };
const conversationMemory = new Map<string, ChatMsg[]>();
const reservationMemory = new Map<string, ChatMsg[]>();

function getHistory(map: Map<string, ChatMsg[]>, id: string, max: number): ChatMsg[] {
  const arr = map.get(id) ?? [];
  // keep only the last N turns to avoid context bloat
  return arr.slice(-max);
}

function pushHistory(map: Map<string, ChatMsg[]>, id: string, msg: ChatMsg, max: number) {
  const arr = map.get(id) ?? [];
  arr.push(msg);
  // trim to last max
  const trimmed = arr.slice(-max);
  map.set(id, trimmed);
}

// Specialized agent that plans and executes API calls for reservations
async function reservationAgent(message: string, conversationId: string = 'default') {
  // Ensure spec is loaded
  if (!openapi) {
    await loadOpenApiSpec();
  }

  // Fast-path: data load/listing of reservations without LLM planning
  if (isDataLoadQuery(message)) {
    const url = `${RIDE_API_BASE_URL}/api/reservations`;
    console.log(`📥 Data load requested -> GET ${url}`);
    const apiResp = await axios.get(url);
    const reply = `📋 Loaded ${Array.isArray(apiResp.data?.items) ? apiResp.data.items.length : 0} reservations.`;
    pushHistory(reservationMemory, conversationId, { role: 'user', content: message }, 20);
    pushHistory(reservationMemory, conversationId, { role: 'assistant', content: reply }, 20);
    return { reply, result: apiResp.data };
  }

  const systemPrompt = `
You are an intelligent API assistant that plans calls to the Reservations API. Below is the OpenAPI specification you must follow:
${JSON.stringify(openapi, null, 2)}

Your task: choose the correct endpoint, HTTP method, and JSON body. You must respond with ONE JSON object only, with these keys: endpoint, method, parameters.

Strict rules:
- Respond with strictly valid JSON. No code fences, no extra text.
- For creating a reservation, use endpoint "/api/reservations" and method "POST" with parameters: { name: string; date: string; partySize: number; notes?: string }.
- The "date" MUST be an ISO 8601 UTC date-time string with a trailing Z (Zulu). Example: "2025-10-19T12:00:00Z". Do NOT use a separate "time" field; include time inside the ISO string.
- The "partySize" MUST be a number (not a string) and greater than 0.
- Do NOT invent or include fields not in the schema (e.g., no "time" top-level field). Use only allowed fields.
- If any required field is missing or the format is unclear, ask the user for the missing information INSTEAD of guessing; in that case, still respond in JSON with ONLY this shape:
  { "endpoint": null, "method": null, "parameters": {}, "follow_up": "your question to the user" }

Examples:
1) Create reservation:
{
  "endpoint": "/api/reservations",
  "method": "POST",
  "parameters": {
    "name": "John Doe",
    "date": "2025-10-20T15:00:00Z",
    "partySize": 6,
    "notes": "Window seat"
  }
}

2) Need more info example:
{
  "endpoint": null,
  "method": null,
  "parameters": {},
  "follow_up": "What date and time (in ISO 8601 UTC with Z) should I use, and for how many people?"
}`;

  const history = getHistory(reservationMemory, conversationId, 10);
  const messages: ChatMsg[] = [
    { role: 'system', content: systemPrompt },
    ...history,
    { role: 'user', content: message },
  ];

  const ollamaResp = await axios.post(
    "http://localhost:11434/api/chat",
    {
      model: MODEL,
      messages,
      stream: false,
      // Ask Ollama to return strict JSON if supported
      format: "json",
    },
    { timeout: 120_000 }
  );

  const modelReply = ollamaResp?.data?.message?.content ?? "";
  console.log("🧠 Reservation agent replied:", modelReply);

  const parsed = extractJson(modelReply);
  if (!parsed) {
    // store raw assistant reply to maintain continuity
    pushHistory(reservationMemory, conversationId, { role: 'user', content: message }, 20);
    pushHistory(reservationMemory, conversationId, { role: 'assistant', content: modelReply }, 20);
    return { reply: modelReply };
  }

  // If the model asked for more info, surface that as the reply
  if (parsed.follow_up) {
    const follow = String(parsed.follow_up);
    pushHistory(reservationMemory, conversationId, { role: 'user', content: message }, 20);
    pushHistory(reservationMemory, conversationId, { role: 'assistant', content: follow }, 20);
    return { reply: follow };
  }

  const { endpoint, method, parameters } = parsed;
  if (!endpoint || !method) {
    pushHistory(reservationMemory, conversationId, { role: 'user', content: message }, 20);
    pushHistory(reservationMemory, conversationId, { role: 'assistant', content: 'Could not determine API action.' }, 20);
    return { reply: "Could not determine API action." };
  }

  const url = `${RIDE_API_BASE_URL}${endpoint}`;
  console.log(`🚀 Executing ${method.toUpperCase()} ${url}`);

  // Normalize parameters before calling API
  const { params: normalizedParams, followUp } = normalizeReservationParams(parameters);
  if (followUp) {
    // Keep conversation continuity
    pushHistory(reservationMemory, conversationId, { role: 'user', content: message }, 20);
    pushHistory(reservationMemory, conversationId, { role: 'assistant', content: followUp }, 20);
    return { reply: followUp };
  }

  // Validate minimal required fields for create
  if (String(method).toLowerCase() === 'post' && endpoint === '/api/reservations') {
    const errs: string[] = [];
    if (!normalizedParams?.name || typeof normalizedParams.name !== 'string') errs.push('name (string)');
    if (!normalizedParams?.date || typeof normalizedParams.date !== 'string') errs.push('date (ISO 8601 with Z)');
    if (normalizedParams?.partySize === undefined || typeof normalizedParams.partySize !== 'number' || normalizedParams.partySize <= 0) errs.push('partySize (number > 0)');
    if (errs.length) {
      const ask = `Missing or invalid: ${errs.join(', ')}. Please provide them. Example date: 2025-10-20T15:00:00Z.`;
      pushHistory(reservationMemory, conversationId, { role: 'user', content: message }, 20);
      pushHistory(reservationMemory, conversationId, { role: 'assistant', content: ask }, 20);
      return { reply: ask };
    }
  }

  let apiResp;
  switch ((method as string).toLowerCase()) {
    case "post":
      apiResp = await axios.post(url, normalizedParams);
      break;
    case "get":
      apiResp = await axios.get(url, { params: normalizedParams });
      break;
    case "put":
      apiResp = await axios.put(url, normalizedParams);
      break;
    case "delete":
      apiResp = await axios.delete(url, { data: normalizedParams });
      break;
    default:
      return { reply: `Unsupported method: ${method}` };
  }

  const successReply = `✅ ${String(method).toUpperCase()} ${endpoint} executed.`;
  // persist user + assistant messages
  pushHistory(reservationMemory, conversationId, { role: 'user', content: message }, 20);
  pushHistory(reservationMemory, conversationId, { role: 'assistant', content: successReply }, 20);

  return {
    reply: successReply,
    result: apiResp.data,
  };
}

// Generic conversation agent for small talk and general Q&A
async function conversationAgent(message: string, conversationId: string = 'default') {
  const intro = `You are a friendly helpful assistant. Keep responses concise.`;
  const history = getHistory(conversationMemory, conversationId, 20);
  const messages: ChatMsg[] = [
    { role: 'system', content: intro },
    ...history,
    { role: 'user', content: message },
  ];

  const resp = await axios.post(
    "http://localhost:11434/api/chat",
    {
      model: MODEL,
      messages,
      stream: false,
    },
    { timeout: 60_000 }
  );
  const text = resp?.data?.message?.content ?? "";
  // persist user + assistant
  pushHistory(conversationMemory, conversationId, { role: 'user', content: message }, 20);
  pushHistory(conversationMemory, conversationId, { role: 'assistant', content: text || '' }, 20);
  return { reply: text || "" };
}

router.post("/chat", async (req, res) => {
  const { message, conversationId } = req.body as { message: string; conversationId?: string };
  const convId = conversationId || 'default';

  try {
    if (isReservationQuery(message)) {
      const result = await reservationAgent(message, convId);
      return res.json(result);
    } else {
      const result = await conversationAgent(message, convId);
      return res.json(result);
    }
  } catch (error: any) {
    const status = error?.response?.status;
    const data = error?.response?.data;
    console.error("❌ Error in /chat:", status, data || error?.message || error);
    return res.status(502).json({ error: "Agent error", status, data });
  }
});

// Optional: clear conversation memory
router.post('/chat/reset', (req: Request, res: Response) => {
  const { conversationId } = req.body as { conversationId?: string };
  const convId = conversationId || 'default';
  conversationMemory.delete(convId);
  reservationMemory.delete(convId);
  return res.json({ ok: true });
});

// Expose the raw OpenAPI spec for debugging
router.get('/openapi/raw', async (_req: Request, res: Response) => {
  try {
    await loadOpenApiSpec();
    return res.json(openapi);
  } catch (e) {
    return res.status(502).json({ error: 'Failed to load OpenAPI spec' });
  }
});

// Expose a human-readable summary of the spec
router.get('/openapi/summary', async (_req: Request, res: Response) => {
  try {
    await loadOpenApiSpec();
    return res.type('text/plain').send(summarizeOpenAPI(openapi));
  } catch (e) {
    return res.status(502).json({ error: 'Failed to load OpenAPI spec' });
  }
});
export default router;
