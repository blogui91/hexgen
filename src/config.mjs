import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_FILE = 'hexgen.config.json';

/**
 * Todas las decisiones "de elección". Cada una se puede fijar en hexgen.config.json
 * (con `hexgen init`) y cambiarse para una pantalla concreta al correr `hexgen screen`.
 * Agregar una opción nueva aquí la hace aparecer automáticamente en ambos flujos.
 */
export const CHOICES = [
  {
    key: 'dataLayer',
    label: 'Capa de datos de la pantalla',
    default: 'server-actions',
    options: [
      { value: 'server-actions', label: 'Server Actions', hint: 'Server Component carga datos, formularios con useActionState (recomendado)' },
      { value: 'react-query', label: 'React Query', hint: 'Client Component + route handlers en /api + useQuery/useMutation' },
    ],
  },
  {
    key: 'validation',
    label: 'Validación de entradas en el borde (actions / API)',
    default: 'zod',
    options: [
      { value: 'zod', label: 'zod', hint: 'esquemas tipados' },
      { value: 'none', label: 'Manual', hint: 'parseo simple sin dependencias' },
    ],
  },
  {
    key: 'adapter',
    label: 'Adaptador que usará el container para repositorios nuevos',
    default: 'http',
    options: [
      { value: 'http', label: 'HTTP (fetch)', hint: 'consume tu API vía API_BASE_URL' },
      { value: 'in-memory', label: 'En memoria', hint: 'útil para prototipar sin backend' },
    ],
  },
  {
    key: 'inMemoryAdapter',
    label: '¿Generar también un adaptador en memoria para cada repositorio nuevo?',
    default: true,
    options: [
      { value: true, label: 'Sí', hint: 'sirve para pruebas y para prototipar' },
      { value: false, label: 'No' },
    ],
  },
  {
    key: 'tests',
    label: 'Pruebas para casos de uso nuevos',
    default: 'vitest',
    options: [
      { value: 'vitest', label: 'Vitest' },
      { value: 'jest', label: 'Jest' },
      { value: 'none', label: 'Sin pruebas' },
    ],
  },
  {
    key: 'styling',
    label: 'Estilos del esqueleto de UI',
    default: 'tailwind',
    options: [
      { value: 'tailwind', label: 'Tailwind', hint: 'clases utilitarias básicas' },
      { value: 'none', label: 'Sin estilos', hint: 'HTML semántico plano' },
    ],
  },
  {
    key: 'format',
    label: 'Formatear archivos generados',
    default: 'none',
    options: [
      { value: 'prettier', label: 'Prettier', hint: 'usa el prettier del proyecto' },
      { value: 'none', label: 'No formatear' },
    ],
  },
];

export const choiceDefaults = () => Object.fromEntries(CHOICES.map((c) => [c.key, c.default]));

export const optionLabel = (key, value) => {
  const choice = CHOICES.find((c) => c.key === key);
  return choice?.options.find((o) => o.value === value)?.label ?? String(value);
};

/** Resumen corto de las elecciones, p. ej. "Server Actions · zod · HTTP (fetch) · Vitest". */
export const describeChoices = (choices) =>
  ['dataLayer', 'validation', 'adapter', 'tests', 'styling'].map((k) => optionLabel(k, choices[k])).join(' · ');

export const DEFAULT_CONFIG = {
  paths: {
    featuresDir: 'src/features',
    appDir: 'src/app',
    sharedDir: 'src/shared',
    featuresAlias: '@/features',
    sharedAlias: '@/shared',
  },
  // Subcarpetas dentro de cada feature. Ajústalas si tu equipo usa otros nombres.
  layout: {
    entities: 'domain/entities',
    repositories: 'domain/repositories',
    useCases: 'application/use-cases',
    adapters: 'infrastructure/repositories',
    screens: 'presentation/screens',
    container: 'container.ts',
    publicApi: 'index.ts',
  },
  useCaseSuffix: 'UseCase',
  choices: choiceDefaults(),
  ai: {
    enabled: false,
    provider: 'ollama',
    host: 'http://localhost:11434',
    model: 'qwen2.5-coder:7b',
    timeoutMs: 180000,
  },
};

const exists = (p) => fs.existsSync(p);

/** Detecta valores razonables mirando el proyecto (carpetas, alias de tsconfig, prettier). */
export function detectProjectDefaults(cwd) {
  const detected = structuredClone(DEFAULT_CONFIG);
  const candidates = ['src/features', 'src/feature', 'features', 'src/modules'];
  detected.paths.featuresDir = candidates.find((c) => exists(path.join(cwd, c))) ?? 'src/features';
  detected.paths.appDir = ['src/app', 'app'].find((c) => exists(path.join(cwd, c))) ?? 'src/app';
  detected.paths.sharedDir = detected.paths.featuresDir.startsWith('src/') ? 'src/shared' : 'shared';

  const alias = (dir) => aliasFor(cwd, dir);
  detected.paths.featuresAlias = alias(detected.paths.featuresDir);
  detected.paths.sharedAlias = alias(detected.paths.sharedDir);

  const pkg = readJson(path.join(cwd, 'package.json')) ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps.prettier) detected.choices.format = 'prettier';
  if (deps.jest && !deps.vitest) detected.choices.tests = 'jest';
  if (!deps.tailwindcss) detected.choices.styling = 'none';
  return detected;
}

/** Busca en tsconfig.paths un alias que apunte a `dir` (p. ej. "@/*" -> "./src/*" da "@/features"). */
export function aliasFor(cwd, dir) {
  const tsconfig = readJson(path.join(cwd, 'tsconfig.json'));
  const paths = tsconfig?.compilerOptions?.paths ?? {};
  const norm = (p) => p.replace(/^\.\//, '').replace(/\/\*$/, '').replace(/\/$/, '');
  for (const [key, targets] of Object.entries(paths)) {
    if (!key.endsWith('/*')) continue;
    for (const target of targets) {
      const base = norm(target);
      if (dir === base || dir.startsWith(base + '/')) {
        const rest = base === '' ? dir : dir.slice(base.length + 1);
        return [key.slice(0, -2), rest].filter(Boolean).join('/');
      }
    }
  }
  return null; // sin alias: se usarán rutas relativas
}

export function readJson(file) {
  try {
    // tsconfig admite comentarios y comas finales
    const raw = fs.readFileSync(file, 'utf8');
    try {
      return JSON.parse(raw);
    } catch {
      // continúa: limpia comentarios y comas finales
    }
    return JSON.parse(raw.replace(/\/\*[\s\S]*?\*\/|(^|[^:"'])\/\/.*$/gm, '$1').replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return null;
  }
}

function merge(base, extra) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(extra ?? {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object' ? merge(out[k], v) : v;
  }
  return out;
}

export function loadConfig(cwd) {
  const file = path.join(cwd, CONFIG_FILE);
  const fromFile = exists(file) ? readJson(file) : null;
  return { config: merge(detectProjectDefaults(cwd), fromFile), hasFile: Boolean(fromFile), file };
}

export function saveConfig(cwd, config) {
  const file = path.join(cwd, CONFIG_FILE);
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return file;
}
