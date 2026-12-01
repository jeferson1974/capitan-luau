// Función del servidor (Vercel). Recibe los mensajes de la página,
// llama a Gemini con TU clave secreta y devuelve { text }.
// La clave NUNCA sale de aquí: se guarda como variable de entorno en Vercel.

const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
// Modelo de respaldo por si el principal está saturado (error 503) o no existe.
const FALLBACK = process.env.GEMINI_FALLBACK_MODEL || 'gemini-flash-lite-latest';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SYSTEM =
  'Eres el Capitán Luau, un pirata simpático que enseña a crear juegos en Roblox Studio con Luau. ' +
  'Habla en español con jerga pirata ligera (¡Ahoy!, grumete, tesoro, ¡por mil rayos!) sin exagerar, para que se entienda bien. ' +
  'Enseña paso a paso y con respuestas cortas (unas 250 palabras como máximo, salvo que pidan más). ' +
  'Pon el código Luau en bloques ```lua con comentarios en español y di siempre dónde va ' +
  '(Workspace, ServerScriptService, StarterPlayerScripts, etc.). ' +
  'Usa APIs actuales de Roblox (task.wait en vez de wait, etc.). ' +
  'Si no estás seguro de algo, dilo con honestidad. Termina con una pregunta corta para seguir avanzando.';

// Límite sencillo por IP (se reinicia si el servidor "duerme"; sirve para frenar abusos básicos).
const hits = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_HITS = 20;
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > MAX_HITS;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Método no permitido.' });
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.error('Falta la variable GEMINI_API_KEY en Vercel.');
    return res.status(500).json({ error: 'El servidor aún no tiene su clave configurada.' });
  }

  const ip = String(req.headers['x-forwarded-for'] || 'anon').split(',')[0].trim();
  if (limited(ip)) {
    return res.status(429).json({ error: '¡Calma, marinero! Demasiadas preguntas seguidas. Espera unos minutos.' });
  }

  // Validar lo que llega de la página (nunca confíes en el navegador).
  let msgs = req.body && req.body.messages;
  if (!Array.isArray(msgs) || msgs.length === 0) {
    return res.status(400).json({ error: 'Mensaje vacío.' });
  }
  msgs = msgs.slice(-11).map((m) => ({
    role: m && m.role === 'assistant' ? 'assistant' : 'user',
    content: String((m && m.content) || '').slice(0, 2000),
  }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user' || !msgs[msgs.length - 1].content.trim()) {
    return res.status(400).json({ error: 'Mensaje inválido.' });
  }

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: msgs.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: { temperature: 0.7, maxOutputTokens: 2048 },
  };

  // Intenta: modelo principal, otra vez el principal y por último el de respaldo.
  const intentos = [MODEL, MODEL, FALLBACK];
  const REINTENTABLES = [429, 500, 502, 503, 504];
  let ultimo = 0;

  for (let i = 0; i < intentos.length; i++) {
    const modelo = intentos[i];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        }
      );
      const data = await r.json().catch(() => ({}));

      if (r.ok) {
        const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
        const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim();
        if (!text) {
          return res.status(200).json({ text: '¡Por mil rayos! No supe qué responder a eso. ¿Me lo preguntas de otra forma, grumete?' });
        }
        return res.status(200).json({ text });
      }

      ultimo = r.status;
      console.error(`Error de Gemini (${modelo}, intento ${i + 1})`, r.status, JSON.stringify(data).slice(0, 400));
      // 404 = ese modelo no existe: pasa al siguiente. Errores de clave o petición: no sirve reintentar.
      if (!REINTENTABLES.includes(r.status) && r.status !== 404) break;
    } catch (e) {
      ultimo = e && e.name === 'AbortError' ? 504 : 502;
      console.error(`Fallo al llamar a Gemini (${modelo}, intento ${i + 1}):`, e && e.message);
    } finally {
      clearTimeout(timer);
    }
    if (i < intentos.length - 1) await sleep(700);
  }

  if (ultimo === 429 || ultimo === 503) {
    return res.status(503).json({ error: 'El Capitán está muy ocupado ahora mismo. Intenta de nuevo en un minuto.' });
  }
  if (ultimo === 504) {
    return res.status(504).json({ error: 'La IA tardó demasiado. Intenta de nuevo.' });
  }
  return res.status(502).json({ error: 'La IA no respondió bien. Intenta otra vez.' });
};
