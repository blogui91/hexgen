// IA local con Ollama. Solo se envían NOMBRES y FIRMAS (catalogForAi), nunca el código del proyecto.
// La IA propone un plan; el generador (determinista) es el único que escribe archivos.
import { pascal, words } from './naming.mjs';

// Palabras que no cambian la intención: LogoutUser ≈ Logout, GetMyProfile ≈ GetProfile.
const FILLER = new Set(['user', 'current', 'my', 'account', 'the', 'data', 'info']);
const essence = (name) => words(name).filter((w) => !FILLER.has(w)).join('-');

export async function listOllamaModels(host) {
  const res = await fetch(`${host.replace(/\/$/, '')}/api/tags`, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`Ollama respondió ${res.status}`);
  const body = await res.json();
  return (body.models ?? []).map((m) => ({ name: m.name, size: m.details?.parameter_size ?? '' }));
}

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    reuse: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, reason: { type: 'string' } },
        required: ['id', 'reason'],
      },
    },
    create: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          kind: { type: 'string', enum: ['query', 'command'] },
          description: { type: 'string' },
          entity: { type: 'string' },
          entityFields: { type: 'string' },
          input: { type: 'string' },
          output: { type: 'string', enum: ['entity', 'entity[]', 'void'] },
          reason: { type: 'string' },
        },
        required: ['name', 'kind', 'description', 'entity', 'entityFields', 'input', 'output', 'reason'],
      },
    },
  },
  required: ['reuse', 'create'],
};

const SYSTEM_PROMPT = `You are a senior software architect helping a developer build a Next.js screen with hexagonal architecture (ports & adapters).
Each feature has: domain (entities, repository ports), application (use cases with a single execute method), infrastructure (adapters), presentation (screens).

Your job: given a screen description and the CATALOG of existing use cases, return a JSON plan.

Rules:
1. REUSE first. If an existing use case in the catalog already does what the screen needs (in ANY feature), put its exact "id" in "reuse". Never recreate it.
2. Think about EVERYTHING the screen does: every piece of data it SHOWS needs a "query" (reuse one if it exists, e.g. a "get current user" to show name/email), and every action the user TAKES needs a "command".
3. Only "create" use cases that do not exist yet. One use case = one user intention (e.g. GetUserSettings, UpdateUserSettings). Keep it minimal: no use case the description does not need.
4. Names: English, PascalCase, verb first (Get, List, Search, Create, Update, Delete, ...), WITHOUT the "UseCase" suffix.
5. kind: "query" if it only reads data, "command" if it changes data.
6. entity: English PascalCase singular domain entity the use case works with. Prefer existing entities of the target feature. Do NOT reuse an entity name that belongs to another feature for a different concept (e.g. settings of a user are "UserSettings", not "User").
7. entityFields: comma separated "name:type" (types: string, number, boolean), only for new entities; empty string otherwise. Include "id:string".
8. input: comma separated "name:type" the execute method receives (append ? for optional, e.g. "page?:number"). Empty string if none.
9. output: "entity", "entity[]" or "void".
10. reason: one short sentence in Spanish explaining the decision.
Return ONLY the JSON object.`;

/**
 * Pide a la IA local un plan de casos de uso para la pantalla.
 * Devuelve { reuse: [{id, reason}], create: [{...}], raw } ya saneado contra el catálogo real.
 */
export async function proposePlan({ ai, screenName, description, feature, catalog, scan }) {
  const user = JSON.stringify(
    {
      screen: screenName,
      targetFeature: feature,
      description,
      catalog,
    },
    null,
    1,
  );
  const res = await fetch(`${ai.host.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(ai.timeoutMs ?? 180000),
    body: JSON.stringify({
      model: ai.model,
      stream: false,
      format: PLAN_SCHEMA,
      options: { temperature: 0.1 },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Ollama respondió ${res.status}: ${await res.text()}`);
  const body = await res.json();
  const content = body.message?.content ?? '';
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`La IA no devolvió JSON válido:\n${content.slice(0, 400)}`);
  }
  return sanitize(parsed, scan, feature);
}

/** Corrige lo que la IA suele hacer mal: ids inexistentes, sufijo UseCase, duplicar algo que ya existe. */
function sanitize(parsed, scan, feature) {
  const reuse = new Map();
  const create = [];
  const byBase = new Map(scan.useCases.map((u) => [u.baseName.toLowerCase(), u]));

  for (const r of parsed.reuse ?? []) {
    const id = String(r.id ?? '');
    const found = scan.findUseCase(id) ?? scan.useCases.find((u) => u.className === id || u.baseName === id || id.endsWith(`/${u.className}`));
    if (found) reuse.set(found.id, { id: found.id, reason: r.reason ?? '' });
  }
  for (const c of parsed.create ?? []) {
    const base = pascal(String(c.name ?? '').replace(/UseCase$/, ''));
    if (!base) continue;
    const existing = byBase.get(base.toLowerCase()) ?? scan.useCases.find((u) => essence(u.baseName) && essence(u.baseName) === essence(base));
    if (existing) {
      reuse.set(existing.id, { id: existing.id, reason: `La IA quería crear ${base}, pero ya existe ${existing.className} en "${existing.feature}".` });
      continue;
    }
    if (create.some((x) => x.name === base)) continue;
    create.push({
      name: base,
      kind: c.kind === 'command' ? 'command' : 'query',
      description: String(c.description ?? ''),
      entity: pascal(c.entity ?? '') || undefined,
      entityFields: String(c.entityFields ?? ''),
      input: String(c.input ?? ''),
      output: ['entity', 'entity[]', 'void'].includes(c.output) ? c.output : undefined,
      reason: String(c.reason ?? ''),
      feature,
    });
  }
  return { reuse: [...reuse.values()], create };
}

// ---------------------------------------------------------------- pruebas unitarias

/** true si el host de Ollama es esta misma máquina. hexgen test envía código fuente: solo a un host local. */
export function isLocalHost(host) {
  try {
    const { hostname } = new URL(host);
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname) || hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

/**
 * Chat con Ollama en streaming. Llama onProgress({ phase, tokens, tokensPerSecond }) mientras genera.
 * El tiempo de espera es por inactividad: firstTokenMs para leer el contexto y idleMs entre tokens.
 */
export async function chatStream({ ai, model, think, numCtx, messages, onProgress = () => {}, firstTokenMs, idleMs = 120000 }) {
  const controller = new AbortController();
  let timer;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(`Ollama no respondió en ${Math.round(ms / 1000)} s`)), ms);
  };
  arm(firstTokenMs ?? Math.max(ai.timeoutMs ?? 180000, 300000));
  try {
    const res = await fetch(`${ai.host.replace(/\/$/, '')}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: model ?? ai.model,
        stream: true,
        ...(think === undefined ? {} : { think }),
        // Sin esto Ollama recorta el contexto a 2-4k tokens y el modelo no ve el archivo completo.
        options: { temperature: 0.2, num_ctx: numCtx ?? 8192 },
        messages,
      }),
    });
    if (!res.ok) throw new Error(`Ollama respondió ${res.status}: ${await res.text()}`);
    onProgress({ phase: 'reading', tokens: 0 });
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let tokens = 0;
    let thinkingTokens = 0;
    let started = 0;
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.error) throw new Error(`Ollama: ${msg.error}`);
        if (msg.message?.thinking) onProgress({ phase: 'thinking', tokens: ++thinkingTokens });
        const piece = msg.message?.content ?? '';
        if (piece) {
          if (!started) started = Date.now();
          content += piece;
          tokens++;
          const secs = (Date.now() - started) / 1000;
          onProgress({ phase: 'writing', tokens, tokensPerSecond: secs > 1 ? tokens / secs : 0 });
        }
        arm(idleMs);
        if (msg.done) return content;
      }
    }
    return content;
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Extrae el bloque de código TypeScript más largo de la respuesta (o todo el texto si no hay bloques). */
export function extractCode(content) {
  const blocks = [...content.matchAll(/```(?:ts|typescript|tsx)?[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  if (blocks.length) return blocks.sort((a, b) => b.length - a.length)[0].trim() + '\n';
  const open = content.match(/```(?:ts|typescript|tsx)?[^\n]*\n([\s\S]*)$/); // respuesta cortada sin cerrar el bloque
  return (open ? open[1] : content).trim() + '\n';
}
