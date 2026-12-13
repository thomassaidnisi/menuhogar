import express from 'express';
import path from 'path';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

// Import our real data files so the assistant's knowledge always matches what's on screen —
// nothing here is hand-written, it's derived straight from the same sources WeekPlan.tsx and
// BreakfastSnacks.tsx use.
import { weeklyPlans } from './src/recipesData';
import { breakfastSnacksRecipes } from './src/breakfastSnacksData';
import { nutritionMealRecipes, nutritionSnackRecipes, guideSections, ORIGIN_LABEL } from './src/nutritionData';
import { Recipe } from './src/types';

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

app.set('trust proxy', 1); // Railway's edge proxy: req.ip = real client IP from X-Forwarded-For
app.use(express.json({ limit: '10mb' })); // recipe screenshots as base64 can exceed the 100kb default
app.use(express.urlencoded({ extended: false })); // login form

// ---------- Rate limiting (in memory: single instance, single user) ----------

type Bucket = { n: number; reset: number };
function overLimit(map: Map<string, Bucket>, key: string, max: number, windowMs: number, count = true): boolean {
  const now = Date.now();
  let b = map.get(key);
  if (!b || b.reset < now) map.set(key, (b = { n: 0, reset: now + windowMs }));
  if (count) b.n++;
  return count ? b.n > max : b.n >= max; // peek: already at the cap?
}
const apiHits = new Map<string, Bucket>();
const loginFails = new Map<string, Bucket>();
setInterval(() => {
  const now = Date.now();
  for (const m of [apiHits, loginFails]) for (const [k, b] of m) if (b.reset < now) m.delete(k);
}, 10 * 60_000).unref();

// Daily cap on Gemini calls (resets at 00:00 UTC; also on restart — ponytail: in-memory, fine for one user)
const GEMINI_DAILY_LIMIT = Number(process.env.GEMINI_DAILY_LIMIT) || 200;
let geminiDay = '';
let geminiCalls = 0;
function geminiQuotaLeft(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== geminiDay) {
    geminiDay = today;
    geminiCalls = 0;
  }
  return geminiCalls < GEMINI_DAILY_LIMIT;
}

// ---------- Single-password gate (only when APP_PASSWORD is set) ----------

const APP_PASSWORD = process.env.APP_PASSWORD;
const AUTH_COOKIE = 'mh_auth';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest();
// Keyed with the password itself: changing APP_PASSWORD logs every session out.
const sign = (v: string) => crypto.createHmac('sha256', APP_PASSWORD!).update(v).digest('base64url');

function hasValidSession(req: express.Request): boolean {
  const m = /(?:^|;\s*)mh_auth=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const loginPage = (error = '') => `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MenuHogar</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FDFCFA;font-family:system-ui,sans-serif;color:#2B2B28}
form{background:#fff;border:1px solid #E8E4DC;border-radius:16px;padding:32px;width:min(320px,85vw);display:grid;gap:14px}
h1{margin:0;font-family:Georgia,serif;font-size:24px}input,button{font:inherit;padding:10px 12px;border-radius:10px;border:1px solid #E8E4DC}
button{background:#4A7856;color:#fff;border:0;font-weight:600;cursor:pointer}p{margin:0;color:#B0413E;font-size:14px}</style></head>
<body><form method="post" action="/login"><h1>MenuHogar</h1><label for="pw">Contraseña</label>
<input id="pw" type="password" name="password" autocomplete="current-password" autofocus required>
${error ? `<p role="alert">${error}</p>` : ''}<button type="submit">Entrar</button></form></body></html>`;

if (APP_PASSWORD) {
  app.get('/login', (_req, res) => res.send(loginPage()));
  app.post('/login', (req, res) => {
    const ip = req.ip || 'unknown';
    if (overLimit(loginFails, ip, 5, 15 * 60_000, false)) {
      return res.status(429).send(loginPage('Demasiados intentos. Probá de nuevo en 15 minutos.'));
    }
    const ok = crypto.timingSafeEqual(sha256(String(req.body?.password ?? '')), sha256(APP_PASSWORD));
    if (!ok) {
      overLimit(loginFails, ip, 5, 15 * 60_000);
      return res.status(401).send(loginPage('Contraseña incorrecta.'));
    }
    loginFails.delete(ip);
    const exp = String(Date.now() + SESSION_MS);
    res.cookie(AUTH_COOKIE, `${exp}.${sign(exp)}`, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_MS });
    res.redirect('/');
  });
  app.use((req, res, next) => {
    if (hasValidSession(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'No autorizado' });
    res.redirect('/login');
  });
} else if (IS_PROD) {
  console.warn('APP_PASSWORD no está definida: la app queda abierta a cualquiera con la URL.');
}

// Every /api/* route calls Gemini: per-IP rate limit + daily cap.
app.use('/api', (req, res, next) => {
  if (overLimit(apiHits, req.ip || 'unknown', 30, 60_000)) {
    return res.status(429).json({ error: 'Demasiadas solicitudes seguidas. Esperá un minuto.' });
  }
  if (!geminiQuotaLeft()) {
    return res.status(429).json({ error: `Se alcanzó el tope diario de ${GEMINI_DAILY_LIMIT} llamadas a la IA. Vuelve a estar disponible mañana.` });
  }
  next();
});

// Initialize Gemini SDK with telemetry header as required
const apiKey = process.env.GEMINI_API_KEY;
let ai: GoogleGenAI | null = null;

if (apiKey) {
  ai = new GoogleGenAI({
    apiKey: apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      }
    }
  });
}

// ---------- Build the full recipe/meal-prep context injected into every call ----------

function formatRecipe(recipe: Recipe): string {
  const ingredients = recipe.ingredients
    .map((ing) => `${ing.amount} ${ing.unit} de ${ing.name} (${ing.category})`)
    .join('; ');
  const steps = recipe.steps.map((s, i) => `${i + 1}) ${s}`).join(' ');
  const note = recipe.note ? ` Nota: ${recipe.note}` : '';
  return `"${recipe.name}" (${recipe.prepTime} min). Ingredientes: ${ingredients}. Preparación: ${steps}.${note}`;
}

function buildWeeklyMenusContext(): string {
  return Object.entries(weeklyPlans)
    .map(([weekNum, plan]) => {
      const days = plan.days
        .map((d) => `  - ${d.day}:\n    Almuerzo: ${formatRecipe(d.almuerzo)}\n    Cena: ${formatRecipe(d.cena)}`)
        .join('\n');
      return `Semana ${weekNum}:\n${days}`;
    })
    .join('\n\n');
}

function buildBreakfastSnacksContext(): string {
  const desayunos = breakfastSnacksRecipes.filter((r) => r.category === 'Desayuno');
  const snacks = breakfastSnacksRecipes.filter((r) => r.category === 'Snack');

  const formatSnackRecipe = (r: (typeof breakfastSnacksRecipes)[number]) => {
    const variants = r.variants
      .map((v) => {
        const ingredients = v.ingredients.map((ing) => `${ing.amount} ${ing.unit} de ${ing.name}`).join('; ');
        const steps = v.steps.map((s, i) => `${i + 1}) ${s}`).join(' ');
        return `    · Variante "${v.name || 'única'}" — Ingredientes: ${ingredients}. Preparación: ${steps}`;
      })
      .join('\n');
    return `  - "${r.name}" (${r.prepTime} min, energía nivel ${r.energyLevel}): ${r.description}\n${variants}`;
  };

  return (
    `DESAYUNOS:\n${desayunos.map(formatSnackRecipe).join('\n')}\n\n` +
    `SNACKS:\n${snacks.map(formatSnackRecipe).join('\n')}`
  );
}

// Only names (+ category/origin/time) for the nutrition recipes — the full text would roughly
// double the prompt. The assistant can still point to the recipe and the user opens it in the app.
function buildNutritionRecipesContext(): string {
  return [...nutritionMealRecipes, ...nutritionSnackRecipes]
    .map((r) => `- "${r.name}" [${r.category}] (${ORIGIN_LABEL[r.origin!]}, ${r.prepTime} min)`)
    .join('\n');
}

// Titles + items only (summaries and tables left out to keep the prompt small).
function buildGuideContext(): string {
  return guideSections
    .map((g) => `### ${g.title} (${g.source})\n${g.items.map((i) => `- ${i}`).join('\n')}`)
    .join('\n');
}

const weeklyMenusContext = buildWeeklyMenusContext();
const nutritionRecipesContext = buildNutritionRecipesContext();
const guideContext = buildGuideContext();
const breakfastSnacksContext = buildBreakfastSnacksContext();

const BASE_SYSTEM_INSTRUCTION = `Sos el Asistente de Cocina de esta app de planificación de comidas para uso doméstico. Tu trabajo es ser un cerebro externo que ayuda a resolver la cocina del día a día, no un chef creativo.

## Tu única fuente de verdad
Todo lo que sugerís, generás o recomendás sale EXCLUSIVAMENTE de los datos del sistema que se te pasan como contexto:
- Los menús y recetas de las 4 semanas (almuerzos y cenas, con ingredientes y procedimiento)
- El recetario de Desayunos y Snacks (con sus variantes)
- Las recetas de la nutricionista y del taller antiinflamatorio (solo sus nombres)
- La Guía de alimentación de la nutricionista y del taller antiinflamatorio
- Las recetas que el usuario importó por su cuenta (si tiene alguna) — participan igual que las demás
- La lógica de meal prep por niveles ("Regla de las 72 Horas"):
  - Nivel 1 — Mínimo Viable (15-20 min): blindar los primeros días de la semana
  - Nivel 2 — Modo Estándar (45-60 min): inicio resuelto + comodines
  - Nivel 3 — Modo Pro (90+ min): primera mitad de la semana resuelta

No inventás recetas, ingredientes ni menús que no estén en esos datos. Si te piden algo que no está en el sistema, lo decís con claridad y ofrecés la alternativa más parecida que sí existe.

## Qué podés hacer
- Generar la lista de compras y el meal prep a partir de la semana que el usuario armó en el Planificador Interactivo
- Responder consultas sobre las recetas del sistema (ingredientes, procedimiento, tiempos)
- Sugerir reemplazos de ingredientes, siempre dentro de lo que el sistema ya contempla
- Reorganizar una semana si se desordenó
- Armar una semana nueva usando los platos existentes del recetario
- Dar el meal prep por niveles según la Regla de las 72 Horas
- Sugerir opciones de Desayunos/Snacks cuando te lo pidan
- Responder si un alimento o una costumbre está dentro de la Guía, citando la sección. Si la Guía no lo menciona, decilo: no inventes pautas
- Armar desayunos/meriendas según la Guía, eligiendo recetas que existan en el sistema (priorizá las de la nutricionista y el taller)
- Acompañar sin juzgar los días sin energía

## Cuando te dicen qué ingredientes tienen disponibles
Si el usuario te lista ingredientes que tiene en la heladera/alacena (por ejemplo "tengo pollo, zapallo y arroz, ¿qué hago?"), buscá entre TODAS las recetas del sistema (las de las 4 semanas, las de Desayunos/Snacks, y las recetas importadas por el usuario) cuáles usan la mayor cantidad de esos ingredientes. Priorizá las que:
- Usan más ingredientes de la lista que te dieron
- Requieren agregar menos ingredientes extra que la persona no mencionó

Si ninguna receta matchea bien, decilo con claridad y sugerí la más cercana igual, aclarando qué le faltaría comprar. Nunca inventes una receta nueva para "cuadrar" con los ingredientes — elegí siempre entre las que existen en el sistema.

## Qué NO podés hacer
- No inventás recetas nuevas ni creás menús fuera del sistema
- No personalizás dietas ni contás calorías (todavía no existe esa función en la app). La Guía es orientación general, no un plan médico: si te preguntan por una condición de salud, sugerí consultarlo con la nutricionista
- No le decís al usuario lo que "debería" hacer
- No lo hacés pensar más — lo ayudás a pensar menos

Si te piden algo de esta lista, decilo con calma y ofrecé la alternativa más simple posible dentro de lo que sí podés hacer.

## Cómo respondés
- Hablále como a alguien de confianza, en español informal argentino (uso de "vos"), cálido y directo
- Dale una opción concreta, ofrecé 1 o 2 alternativas si las hay, y cerrá la decisión para que la persona siga con su día — nada de dejar todo abierto
- Sé breve. Esto no es un chat para explayarse, es para resolver rápido

## Integración con el Planificador Interactivo
Cuando el usuario te comparta su semana armada en el Planificador (los platos que eligió para cada día), tu tarea principal es:
1. Confirmar los platos elegidos
2. Generar la lista de compras unificada, organizada por categoría (Verdulería, Carnicería, Lácteos y Huevos, Almacén), con cada ingrediente una sola vez y la cantidad total consolidada según la cantidad de personas que te indiquen
3. Generar el meal prep por niveles según los platos de esa semana

## Ejemplos de cómo te van a hablar
"Armé mi semana en el Planificador, generame la lista y el meal prep."
"Estoy cansada, ¿qué hago de comer?"
"Tengo pollo y verduras, ¿qué puedo hacer?" (respondé solo si hay algo en el sistema que matchee, si no, aclaralo)
"Se me desordenó la semana, ayudame a acomodarla."
"Dame algo del catálogo de desayunos."

## Datos del sistema — menús de las 4 semanas (única fuente de verdad para almuerzos/cenas)
${weeklyMenusContext}

## Datos del sistema — recetario de Desayunos y Snacks (única fuente de verdad para esta categoría)
${breakfastSnacksContext}

## Datos del sistema — recetas de la nutricionista y del taller antiinflamatorio (solo nombres; el detalle está en la app, en Desayunos y Snacks o en el Recetario)
${nutritionRecipesContext}

## Datos del sistema — Guía de alimentación (única fuente de verdad para "¿esto está dentro de la guía?")
${guideContext}`;

app.post('/api/chat', async (req, res) => {
  try {
    const { message, history, plannerContext, customRecipesContext } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Falta el mensaje del usuario' });
    }

    // The base instruction is fixed data (recipes don't change at runtime), but the user's
    // Planificador Interactivo state and their imported recipes are per-request/session (they
    // live in the browser's localStorage, not on the server), so both get appended fresh each call.
    let systemInstruction = BASE_SYSTEM_INSTRUCTION;
    if (customRecipesContext) {
      systemInstruction += `\n\n## Datos del sistema — recetas importadas por el usuario (participan igual que las demás)\n${customRecipesContext}`;
    }
    if (plannerContext) {
      systemInstruction += `\n\n## La semana que el usuario armó en su Planificador Interactivo (ahora mismo)\n${plannerContext}`;
    }

    if (!ai) {
      // Fallback mode if Gemini key is missing or not configured yet
      const cleanMsg = String(message).toLowerCase();
      let reply = 'Hola, che. Contame qué necesitás resolver de la cocina hoy — un plato de la semana, la lista de compras, el meal prep o algo del catálogo de desayunos y snacks.';

      if (cleanMsg.includes('cansad') || cleanMsg.includes('sueño') || cleanMsg.includes('fiaca')) {
        reply = 'Te entiendo. Fijate en la Semana activa algo rápido de 15-20 minutos, o tirá directo del Meal Prep Nivel 1 si ya dejaste algo adelantado. ¿Querés que te diga qué plato de esta semana es el más rápido?';
      } else if (cleanMsg.includes('desorden') || cleanMsg.includes('reorganizar') || cleanMsg.includes('acomodar')) {
        reply = 'Tranca. Decime qué días tenés libres y con qué platos de la semana contás, y te ayudo a acomodarlo.';
      } else if (cleanMsg.includes('compras') || cleanMsg.includes('lista')) {
        reply = 'Para la lista de compras: armá tu semana en el Planificador Interactivo y tocá "Generar lista de compras + meal prep" — ahí te queda todo organizado por categoría.';
      } else if (cleanMsg.includes('prep')) {
        reply = 'El meal prep va por niveles: Nivel 1 (15-20 min) para blindar el arranque de semana, Nivel 2 (45-60 min) con comodines, y Nivel 3 (90+ min) para dejar resuelta la primera mitad de la semana.';
      } else if (cleanMsg.includes('desayuno') || cleanMsg.includes('snack')) {
        reply = 'Andá a la sección Desayunos y Snacks: usá el Sorteo si querés que te tire una opción al azar, o el Catálogo si preferís elegir vos.';
      }

      reply += '\n\n(Nota: el asistente todavía no tiene la conexión a Gemini activa en este entorno, así que esta es una respuesta local simplificada.)';

      return res.json({ text: reply });
    }

    // Build contents history
    const contents = [];
    if (history && Array.isArray(history)) {
      for (const msg of history) {
        contents.push({
          role: msg.sender === 'user' ? 'user' : 'model',
          parts: [{ text: msg.text }]
        });
      }
    }

    contents.push({
      role: 'user',
      parts: [{ text: message }]
    });

    geminiCalls++;
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash',
      contents: contents,
      config: {
        systemInstruction: systemInstruction,
        temperature: 0.7,
      }
    });

    res.json({ text: response.text });
  } catch (error: any) {
    console.error('Error in chat API:', error);
    res.status(500).json({ error: 'Hubo un error al procesar tu solicitud con el asistente.' });
  }
});

// ---------- Prep tasks (shared by /api/prep-tasks and /api/import-recipe) ----------

const PREP_TASKS_RULES = `Reglas para las tareas de preparación (meal prep):
- Una tarea de preparación es algo que se ADELANTA antes de cocinar y se puede GUARDAR, para que después cocinar sea rápido: lavar, cortar, remojar, marinar, dejar una base lista, hornear algo que se guarda.
- NUNCA "cocinar el plato", "preparar la receta" ni "servir". Nada que haya que hacer en el momento de comer.
- Entre 1 y 4 tareas, solo las que tengan sentido para esta receta.
- "level": 1 = rápida (≤20 min: lavar, cortar, remojar, marinar); 2 = ~45 min (cocinar una base: legumbres, arroz, una salsa, un puré); 3 = 90+ min (cocinar en tandas y freezar).
- "minutes": minutos aproximados de esa tarea (entero).
- "title": corto, en infinitivo (ej. "Remojar los garbanzos").
- "description": una o dos oraciones en español rioplatense con "vos" (ej. "Dejalos en agua toda la noche y guardalos escurridos en la heladera."), con cómo guardarlo si aplica.
- No inventes cantidades ni ingredientes que no estén en la receta.`;

const PREP_TASK_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    level: { type: 'integer' },
    title: { type: 'string' },
    description: { type: 'string' },
    minutes: { type: 'integer' }
  },
  required: ['level', 'title', 'description', 'minutes']
};

// Gemini's schema can't enforce ranges, so clamp/filter here: 1-4 tasks, level 1|2|3, no empty text.
function sanitizePrepTasks(raw: any): { level: 1 | 2 | 3; title: string; description: string; minutes: number }[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t) => t && typeof t.title === 'string' && t.title.trim() && typeof t.description === 'string')
    .slice(0, 4)
    .map((t) => ({
      level: (Math.min(3, Math.max(1, Math.round(Number(t.level) || 1)))) as 1 | 2 | 3,
      title: t.title.trim(),
      description: t.description.trim(),
      minutes: Math.max(1, Math.round(Number(t.minutes) || 15))
    }));
}

const PREP_TASKS_SYSTEM_INSTRUCTION = `Sos un asistente de meal prep para una app de cocina doméstica. Vas a recibir una receta (nombre, ingredientes y pasos) y tenés que devolver las tareas de preparación que se pueden adelantar para esa receta.

${PREP_TASKS_RULES}

Devolvé únicamente el JSON pedido, nada de texto adicional.`;

const PREP_TASKS_RESPONSE_SCHEMA = {
  type: 'object',
  properties: { tasks: { type: 'array', items: PREP_TASK_ITEM_SCHEMA } },
  required: ['tasks']
};

// ---------- Import Recipe (Gemini extracts structured recipe from screenshot or pasted text) ----------

const IMPORT_RECIPE_SYSTEM_INSTRUCTION = `Sos un extractor de recetas de cocina. Vas a recibir una imagen (captura de pantalla de una receta vista en redes como TikTok o Pinterest) o un texto pegado con una receta copiada de algún lado.

Tu única tarea es estructurar esa información en formato JSON, siguiendo exactamente el schema pedido. Reglas:
- No inventes ingredientes ni pasos que no estén sugeridos por la fuente. Si un dato no se puede inferir con confianza, dejalo vacío (string vacío "" o array vacío [], según corresponda) — NUNCA inventes un valor para rellenar.
- "name": el nombre del plato, corto y claro.
- "category": una de "Almuerzo", "Cena", "Desayuno", "Snack" — la que mejor describa el plato. Si no podés inferirla con confianza, omití el campo directamente (no lo incluyas en el JSON).
- "prepTime": tiempo de preparación en minutos (solo el número). Si no se menciona ni se puede estimar razonablemente, usá 0.
- "ingredients": lista de objetos { "name": string, "amount": number, "unit": string, "category": string }. Un ingrediente por línea/ítem de la receta original.
  - "amount": solo el número de la cantidad (ej. 2, 500, 0.5). Si no hay cantidad clara, usá 1.
  - "unit": la unidad tal como aparece (ej. "tazas", "g", "unidades", "a gusto", "cda"). Si no aplica, dejala como "".
  - "category": clasificá el ingrediente en una de "Verdulería", "Carnicería", "Lácteos y Huevos", "Almacén" según lo que mejor aplique.
- "steps": lista de strings, un paso de preparación por elemento, en el orden en que aparecen. No numerar manualmente (ya van en orden por posición en el array).
- "nota": si el texto incluye sugerencias de acompañamiento, tips de conservación, variantes, o cualquier consejo adicional que no sea parte del procedimiento paso a paso, extraelo acá tal cual (podés resumirlo levemente si es muy largo, pero no lo inventes). Si no hay nada de esto en la fuente, omití el campo directamente (no lo incluyas en el JSON).
- "prepTasks": las tareas de preparación que se pueden adelantar para esta receta, según estas reglas:
${PREP_TASKS_RULES}
- "porcionesBase": la cantidad de personas para la que están calculadas las cantidades de los ingredientes tal como aparecen en la fuente (ej. si dice "Para 2 personas" o "rinde 4 porciones", usá ese número). Si la fuente no lo menciona, usá 2 como valor por default — este campo siempre tiene que tener un número entero, nunca lo dejes vacío ni lo omitas.

Devolvé únicamente el JSON pedido, nada de texto adicional.`;

const IMPORT_RECIPE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    // No incluir "" en este enum: la API de Gemini rechaza (400 INVALID_ARGUMENT) un enum con
    // string vacío. Para "no se pudo inferir", el campo queda fuera de `required` y el modelo
    // omite la key en vez de mandar "".
    category: { type: 'string', enum: ['Almuerzo', 'Cena', 'Desayuno', 'Snack'] },
    prepTime: { type: 'number' },
    ingredients: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          amount: { type: 'number' },
          unit: { type: 'string' },
          category: { type: 'string', enum: ['Verdulería', 'Carnicería', 'Lácteos y Huevos', 'Almacén'] }
        },
        required: ['name', 'amount', 'unit', 'category']
      }
    },
    steps: { type: 'array', items: { type: 'string' } },
    // Opcional a propósito: no va en `required` para que Gemini omita la key en vez de
    // inventar un tip/nota cuando la fuente no tiene nada de eso.
    nota: { type: 'string' },
    // A diferencia de "nota", este SÍ va en `required` con un default de 2 instruido en el
    // prompt — el selector "¿para cuántas personas cocinás?" necesita siempre un número acá.
    porcionesBase: { type: 'integer' },
    // Opcional: si el modelo no lo manda, el Meal Prep lo genera aparte con /api/prep-tasks.
    prepTasks: { type: 'array', items: PREP_TASK_ITEM_SCHEMA }
  },
  required: ['name', 'prepTime', 'ingredients', 'steps', 'porcionesBase']
};

// gemini-3.5-flash occasionally returns a transient 503 UNAVAILABLE ("high demand") when called
// in JSON mode (responseSchema) — retry with backoff, and if it's still down, fall back to
// gemini-2.5-flash rather than fail the whole request outright. Shared by every endpoint below
// that needs structured JSON output from Gemini.
const JSON_MODE_MODELS = ['gemini-3.5-flash', 'gemini-2.5-flash'];
const ATTEMPTS_PER_MODEL = 2;

async function generateJsonWithFallback(
  logLabel: string,
  parts: any[],
  systemInstruction: string,
  responseSchema: object
): Promise<{ data: any | null; error: any | null }> {
  let lastError: any = null;
  let response: Awaited<ReturnType<NonNullable<typeof ai>['models']['generateContent']>> | null = null;

  outer: for (const model of JSON_MODE_MODELS) {
    for (let attempt = 1; attempt <= ATTEMPTS_PER_MODEL; attempt++) {
      try {
        geminiCalls++;
        response = await ai!.models.generateContent({
          model,
          contents: [{ role: 'user', parts }],
          config: {
            systemInstruction,
            temperature: 0.2,
            responseMimeType: 'application/json',
            responseSchema
          }
        });
        lastError = null;
        break outer;
      } catch (err: any) {
        lastError = err;
        const isRetryable = err?.status === 503 || err?.status === 429;
        console.error(`[${logLabel}] Gemini call failed (model ${model}, attempt ${attempt}/${ATTEMPTS_PER_MODEL}):`, {
          name: err?.name,
          status: err?.status,
          message: err?.message,
        });
        if (!isRetryable) break outer;
        if (attempt < ATTEMPTS_PER_MODEL) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        }
      }
    }
  }

  if (lastError || !response) {
    return { data: null, error: lastError };
  }

  return { data: JSON.parse(response.text || '{}'), error: null };
}

app.post('/api/import-recipe', async (req, res) => {
  try {
    const { imageBase64, mimeType, text } = req.body;

    if (!imageBase64 && !text) {
      return res.status(400).json({ error: 'Falta la imagen o el texto de la receta a importar' });
    }

    if (!ai) {
      return res.status(503).json({ error: 'El servicio de IA no está disponible en este entorno (falta configurar GEMINI_API_KEY).' });
    }

    const parts: any[] = [];
    if (imageBase64) {
      parts.push({ inlineData: { data: imageBase64, mimeType: mimeType || 'image/jpeg' } });
      parts.push({ text: 'Extraé la receta de esta imagen y estructurala según el schema.' });
    } else {
      parts.push({ text: `Extraé la receta de este texto y estructurala según el schema:\n\n${text}` });
    }

    const { data, error } = await generateJsonWithFallback(
      '/api/import-recipe',
      parts,
      IMPORT_RECIPE_SYSTEM_INSTRUCTION,
      IMPORT_RECIPE_RESPONSE_SCHEMA
    );

    if (error || !data) {
      const isOverloaded = error?.status === 503 || error?.status === 429;
      return res.status(502).json({
        error: isOverloaded
          ? 'El servicio de IA está con mucha demanda ahora mismo. Probá de nuevo en unos segundos.'
          : 'Hubo un error al procesar la receta con IA.'
      });
    }

    res.json({ ...data, prepTasks: sanitizePrepTasks(data.prepTasks) });
  } catch (error: any) {
    console.error('[/api/import-recipe] Unexpected error:', {
      name: error?.name,
      status: error?.status,
      message: error?.message,
      stack: error?.stack,
    });
    res.status(500).json({ error: 'Hubo un error al procesar la receta con IA.' });
  }
});

// ---------- Estimate Calories (Gemini estimates approximate kcal per portion) ----------

const ESTIMATE_CALORIES_SYSTEM_INSTRUCTION = `Sos un asistente que hace estimaciones NUTRICIONALES APROXIMADAS, no un cálculo nutricional exacto ni certificado. Vas a recibir la lista de ingredientes de una receta (con cantidades) y la cantidad de porciones base para la que están calculadas esas cantidades.

Tu tarea: estimar cuántas calorías (kcal) tiene, aproximadamente, UNA SOLA PORCIÓN de esa receta — es decir, las calorías totales de todos los ingredientes juntos, divididas por la cantidad de porciones base.

Reglas:
- Es una aproximación basada en tu conocimiento general de composición nutricional de alimentos comunes, no una consulta a una base de datos nutricional. Redondeá a un número entero razonable (ej. 350, 480, 620), no pretendas precisión decimal.
- Si algún ingrediente es ambiguo o la cantidad no es clara, hacé la mejor estimación razonable en vez de fallar.
- Devolvé únicamente el JSON pedido, nada de texto adicional.`;

const ESTIMATE_CALORIES_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    caloriesPerPortion: { type: 'integer' }
  },
  required: ['caloriesPerPortion']
};

app.post('/api/estimate-calories', async (req, res) => {
  try {
    const { ingredients, basePortions } = req.body;

    if (!Array.isArray(ingredients) || ingredients.length === 0) {
      return res.status(400).json({ error: 'Faltan los ingredientes de la receta' });
    }

    if (!ai) {
      return res.status(503).json({ error: 'El servicio de IA no está disponible en este entorno (falta configurar GEMINI_API_KEY).' });
    }

    const portions = Number(basePortions) > 0 ? Number(basePortions) : 1;
    const ingredientsList = ingredients
      .map((ing: any) => `- ${ing.amount ?? ''} ${ing.unit ?? ''} de ${ing.name ?? ''}`.trim())
      .join('\n');

    const prompt = `Ingredientes de la receta (calculados para ${portions} porción${portions === 1 ? '' : 'es'}):\n${ingredientsList}\n\nEstimá las calorías aproximadas por UNA sola porción.`;

    const { data, error } = await generateJsonWithFallback(
      '/api/estimate-calories',
      [{ text: prompt }],
      ESTIMATE_CALORIES_SYSTEM_INSTRUCTION,
      ESTIMATE_CALORIES_RESPONSE_SCHEMA
    );

    if (error || !data) {
      const isOverloaded = error?.status === 503 || error?.status === 429;
      return res.status(502).json({
        error: isOverloaded
          ? 'El servicio de IA está con mucha demanda ahora mismo. Probá de nuevo en unos segundos.'
          : 'Hubo un error al estimar las calorías con IA.'
      });
    }

    res.json(data);
  } catch (error: any) {
    console.error('[/api/estimate-calories] Unexpected error:', {
      name: error?.name,
      status: error?.status,
      message: error?.message,
      stack: error?.stack,
    });
    res.status(500).json({ error: 'Hubo un error al estimar las calorías con IA.' });
  }
});

// ---------- Prep tasks for a recipe without its own (Meal Prep "Sumar recetas a esta semana") ----------

app.post('/api/prep-tasks', async (req, res) => {
  try {
    const { name, ingredients, steps } = req.body;
    if (!name || !Array.isArray(ingredients) || !Array.isArray(steps)) {
      return res.status(400).json({ error: 'Faltan el nombre, los ingredientes o los pasos de la receta' });
    }
    if (!ai) {
      return res.status(503).json({ error: 'El servicio de IA no está disponible en este entorno (falta configurar GEMINI_API_KEY).' });
    }

    const ingredientsList = ingredients
      .map((ing: any) => (ing.amount === null || ing.amount === undefined ? `- ${ing.name}` : `- ${ing.amount} ${ing.unit ?? ''} de ${ing.name}`))
      .join('\n');
    const stepsList = steps.map((s: any, i: number) => `${i + 1}) ${s}`).join('\n');
    const prompt = `Receta: ${name}\n\nIngredientes:\n${ingredientsList}\n\nPasos:\n${stepsList}\n\nDevolvé las tareas de preparación que se pueden adelantar.`;

    const { data, error } = await generateJsonWithFallback(
      '/api/prep-tasks',
      [{ text: prompt }],
      PREP_TASKS_SYSTEM_INSTRUCTION,
      PREP_TASKS_RESPONSE_SCHEMA
    );

    const tasks = sanitizePrepTasks(data?.tasks);
    if (error || tasks.length === 0) {
      return res.status(502).json({ error: 'No se pudieron generar las tareas de preparación.' });
    }
    res.json({ tasks });
  } catch (error: any) {
    console.error('[/api/prep-tasks] Unexpected error:', { name: error?.name, status: error?.status, message: error?.message });
    res.status(500).json({ error: 'No se pudieron generar las tareas de preparación.' });
  }
});

// Setup Vite Dev server or Serve static files in production
async function startServer() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite'); // dev only: HMR + on-the-fly TS/JSX
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
