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
      { value: 'biome', label: 'Biome', hint: 'biome check --write: formato y orden de imports' },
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
  // Convención de nombres de archivo: "kebab" (auth.repository.ts, login.use-case.ts) o "pascal" (AuthRepository.ts).
  naming: 'kebab',
  // Cómo se arman los casos de uso (composition root):
  //  "factories": composition.ts con funciones createXUseCase() y API pública de servidor en server.ts
  //  "container": container.ts con un objeto { x: new XUseCase(...) } y API pública en index.ts
  composition: 'factories',
  // Subcarpetas dentro de cada feature. Ajústalas si tu equipo usa otros nombres.
  // En "adapters", {tech} se reemplaza por la tecnología del adaptador (http, in-memory).
  layout: {
    entities: 'domain',
    repositories: 'application/ports',
    useCases: 'application/use-cases',
    adapters: 'infrastructure/{tech}',
    screens: 'presentation/screens',
    container: 'composition.ts', // archivo del composition root ("container.ts" en modo container)
    publicApi: 'server.ts', // donde hexgen expone lo nuevo ("index.ts" en modo container); acepta una lista
  },
  useCaseSuffix: 'UseCase',
  choices: choiceDefaults(),
  ai: {
    enabled: false,
    provider: 'ollama',
    host: 'http://localhost:11434',
    model: 'qwen2.5-coder:7b', // planea: propone qué casos de uso reutilizar o crear (hexgen screen/usecase)
    timeoutMs: 180000,
    // hexgen test envía código fuente: solo corre contra un Ollama en esta máquina salvo que lo permitas aquí.
    allowRemoteHost: false,
    // Segundo modelo, solo para "hexgen test": escribe pruebas unitarias de archivos existentes.
    // Un modelo MoE (mezcla de expertos) rinde mejor en CPU: solo activa una parte de sus parámetros por token.
    tests: {
      model: 'gpt-oss:20b',
      think: 'low', // razonamiento previo: false | true | "low" | "medium" | "high" (gpt-oss solo acepta niveles)
      numCtx: 16384, // contexto que se le da al modelo; el prompt de hexgen test cabe en ~3-4k tokens
      attempts: 3, // intentos: si tsc o las pruebas fallan, se le devuelven los errores al modelo
    },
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

  Object.assign(detected, detectStructure(path.join(cwd, detected.paths.featuresDir), detected));

  const pkg = readJson(path.join(cwd, 'package.json')) ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps.prettier) detected.choices.format = 'prettier';
  else if (deps['@biomejs/biome']) detected.choices.format = 'biome';
  if (deps.jest && !deps.vitest) detected.choices.tests = 'jest';
  if (!deps.tailwindcss) detected.choices.styling = 'none';
  return detected;
}

/**
 * Mira las features que ya existen para seguir su estilo en lugar de imponer el predeterminado:
 * convención de nombres, carpeta de puertos, de entidades, de adaptadores y archivo de API pública.
 */
export function detectStructure(featuresRoot, base) {
  const layout = { ...base.layout };
  let naming = base.naming;
  let composition = base.composition;
  if (!exists(featuresRoot)) return { naming, composition, layout };

  const features = fs.readdirSync(featuresRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(featuresRoot, d.name));
  const anyHas = (sub) => features.some((f) => exists(path.join(f, sub)));
  const firstOf = (options) => options.find(anyHas);

  // Composition root: funciones fábrica (composition.ts) u objeto container (container.ts)
  const hasFactories = anyHas('composition.ts') || anyHas('composition.server.ts');
  if (hasFactories || anyHas('container.ts')) {
    composition = hasFactories ? 'factories' : 'container';
    Object.assign(layout, compositionLayout(composition, { hasServerApi: anyHas('server.ts'), hasIndex: anyHas('index.ts') }));
  }

  layout.repositories = firstOf(['application/ports', 'domain/repositories', 'domain/ports']) ?? layout.repositories;
  // domain/entities solo si ahí vive la mayoría del dominio (no basta con que exista la carpeta)
  const tsFiles = (dir) => (exists(dir) ? fs.readdirSync(dir).filter((n) => /\.tsx?$/.test(n) && !/\.test\./.test(n)).length : 0);
  const inEntities = features.reduce((n, f) => n + tsFiles(path.join(f, 'domain/entities')), 0);
  const loose = features.reduce((n, f) => n + tsFiles(path.join(f, 'domain')), 0);
  if (inEntities || loose) layout.entities = inEntities > loose ? 'domain/entities' : 'domain';
  layout.adapters = firstOf(['infrastructure/repositories', 'infrastructure/adapters']) ?? layout.adapters;

  const sample = [];
  const walk = (dir, depth) => {
    if (depth > 4 || sample.length > 200) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
      else sample.push(entry.name);
    }
  };
  features.forEach((f) => walk(f, 0));
  const kebabFiles = sample.filter((n) => /\.(use-case|repository)\.tsx?$/.test(n)).length;
  const pascalFiles = sample.filter((n) => /^[A-Z]\w*(UseCase|Repository)\.tsx?$/.test(n)).length;
  if (kebabFiles || pascalFiles) naming = kebabFiles >= pascalFiles ? 'kebab' : 'pascal';
  return { naming, composition, layout };
}

/** Archivo del composition root y de la API pública que corresponden a cada estilo de composición. */
export function compositionLayout(composition, { hasServerApi = true, hasIndex = false } = {}) {
  if (composition === 'container') return { container: 'container.ts', publicApi: 'index.ts' };
  return { container: 'composition.ts', publicApi: hasIndex && !hasServerApi ? 'index.ts' : 'server.ts' };
}

/** La API pública puede ser un archivo o varios (p. ej. client.ts y server.ts en Next). */
export const publicApiFiles = (layout) => [].concat(layout.publicApi);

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
