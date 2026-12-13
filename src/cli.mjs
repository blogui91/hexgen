import fs from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { CHOICES, CONFIG_FILE, DEFAULT_CONFIG, compositionLayout, describeChoices, detectProjectDefaults, loadConfig, saveConfig } from './config.mjs';
import { createProject, scanProject, toPosix } from './scanner.mjs';
import { normalizePlan } from './plan.mjs';
import { generate } from './generator.mjs';
import { ask, customizeChoices, screenPrompts, useCaseOnlyPrompts } from './prompts.mjs';
import { isLocalHost, listOllamaModels } from './ai.mjs';
import { analyzeFile, generateTest, listTargets, resolveTarget, writeSkeleton } from './testgen.mjs';
import { checkBoundaries } from './check.mjs';
import { runFormatter } from './format.mjs';

const HELP = `
${pc.bold('hexgen')} — genera pantallas y casos de uso con arquitectura hexagonal en Next.js

${pc.bold('Uso')}
  hexgen                      menú interactivo
  hexgen init                 configura el proyecto (opciones predeterminadas, IA local)
  hexgen screen [Nombre]      nueva pantalla: reutiliza o crea casos de uso y la conecta
  hexgen usecase              solo casos de uso (sin pantalla)
  hexgen list                 lista casos de uso por feature y si están conectados
  hexgen check                valida fronteras entre capas y features (útil en CI)
  hexgen test [archivo|Clase] pruebas unitarias de un archivo existente con el modelo de pruebas

${pc.bold('Opciones')}
  --plan <archivo.json>       no interactivo: genera a partir de un plan
  --dry-run                   muestra qué haría sin escribir nada
  --yes                       no pide confirmación final
  --no-ai                     no ofrece la IA local en esta corrida
  --cwd <carpeta>             raíz del proyecto Next.js (por defecto, la actual)

${pc.bold('Opciones de hexgen test')}
  --missing                   todos los archivos con lógica que aún no tienen prueba
  --model <nombre>            otro modelo de Ollama solo para esta corrida
  --think <false|low|medium|high>  razonamiento previo del modelo
  --attempts <n>              intentos con los errores de tsc y del runner (por defecto 3)
  --no-ai                     solo el esqueleto: dobles listos y un it.todo por comportamiento
  --dry-run                   muestra el prompt que se enviaría y no escribe nada
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--plan', '--cwd', '--model', '--think', '--attempts'].includes(a)) args[a.slice(2)] = argv[++i];
    else if (a === '--missing') args.missing = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--yes' || a === '-y') args.yes = true;
    else if (a === '--no-ai') args.noAi = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else args._.push(a);
  }
  return args;
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) return console.log(HELP);
  const cwd = path.resolve(args.cwd ?? process.cwd());
  let [command, ...rest] = args._;

  if (!command) {
    p.intro(pc.inverse(' hexgen '));
    command = await ask(
      p.select({
        message: '¿Qué quieres hacer?',
        options: [
          { value: 'screen', label: 'Nueva pantalla', hint: 'reutiliza o crea casos de uso' },
          { value: 'usecase', label: 'Nuevos casos de uso', hint: 'sin pantalla' },
          { value: 'list', label: 'Ver casos de uso existentes' },
          { value: 'check', label: 'Validar fronteras de la arquitectura' },
          { value: 'test', label: 'Generar pruebas unitarias', hint: 'de archivos que ya existen' },
          { value: 'init', label: 'Configurar opciones del proyecto' },
        ],
      }),
    );
  }

  switch (command) {
    case 'init':
      return init(cwd);
    case 'screen':
    case 'usecase':
      return create(cwd, command, rest.join(' ') || undefined, args);
    case 'list':
      return list(cwd);
    case 'check':
      return check(cwd);
    case 'test':
      return testCommand(cwd, rest.join(' ') || undefined, args);
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

// ---------------------------------------------------------------- init
async function init(cwd) {
  p.intro(pc.inverse(' hexgen init '));
  const { config: current, hasFile } = loadConfig(cwd);
  const detected = detectProjectDefaults(cwd);
  const config = structuredClone(current);

  p.note(
    [
      `features:  ${current.paths.featuresDir}`,
      `app:       ${current.paths.appDir}`,
      `shared:    ${current.paths.sharedDir}`,
      `alias:     ${current.paths.featuresAlias ?? pc.yellow('sin alias (rutas relativas)')}`,
    ].join('\n'),
    hasFile ? `Rutas actuales (${CONFIG_FILE})` : 'Rutas detectadas',
  );
  if (!(await ask(p.confirm({ message: '¿Son correctas?', initialValue: true })))) {
    for (const key of ['featuresDir', 'appDir', 'sharedDir', 'featuresAlias', 'sharedAlias']) {
      config.paths[key] = (await ask(p.text({ message: key, initialValue: current.paths[key] ?? '' }))) || null;
    }
  }

  // Convención de nombres y estructura de carpetas (detectadas de las features existentes)
  config.naming = await ask(
    p.select({
      message: 'Convención de nombres de archivo',
      initialValue: current.naming,
      options: [
        { value: 'kebab', label: 'kebab-case con rol', hint: 'auth.repository.ts, login.use-case.ts, login-form.tsx' },
        { value: 'pascal', label: 'PascalCase', hint: 'AuthRepository.ts, LoginUseCase.ts, LoginForm.tsx' },
      ],
    }),
  );
  config.composition = await ask(
    p.select({
      message: 'Cómo se arman los casos de uso (composition root)',
      initialValue: current.composition,
      options: [
        { value: 'factories', label: 'Funciones fábrica', hint: 'composition.ts con createLoginUseCase(); API pública en server.ts' },
        { value: 'container', label: 'Objeto container', hint: 'container.ts con { login: new LoginUseCase(...) }; API pública en index.ts' },
      ],
    }),
  );
  if (config.composition !== current.composition) Object.assign(config.layout, compositionLayout(config.composition));
  const layoutKeys = ['entities', 'repositories', 'useCases', 'adapters', 'screens', 'container', 'publicApi'];
  p.note(layoutKeys.map((k) => `${k.padEnd(13)}${[].concat(config.layout[k]).join(', ')}`).join('\n'), 'Carpetas dentro de cada feature');
  if (!(await ask(p.confirm({ message: '¿Son correctas?', initialValue: true })))) {
    for (const key of layoutKeys) {
      const value = await ask(p.text({ message: key, initialValue: [].concat(config.layout[key]).join(', ') }));
      const list = value.split(',').map((s) => s.trim()).filter(Boolean);
      config.layout[key] = key === 'publicApi' && list.length > 1 ? list : list[0] ?? config.layout[key];
    }
  }

  p.log.step('Opciones predeterminadas (se pueden cambiar en cada pantalla)');
  config.choices = await customizeChoices({ ...detected.choices, ...current.choices });

  // IA local
  const host = await ask(p.text({ message: 'Host de Ollama', initialValue: current.ai.host }));
  config.ai.host = host;
  try {
    const models = await listOllamaModels(host);
    if (!models.length) throw new Error('no hay modelos descargados');
    const pick = (message, currentModel) =>
      ask(
        p.select({
          message,
          initialValue: models.some((m) => m.name === currentModel) ? currentModel : models[0].name,
          options: models.map((m) => ({ value: m.name, label: m.name, hint: m.size })),
        }),
      );
    config.ai.enabled = await ask(p.confirm({ message: '¿Activar la IA local para proponer casos de uso?', initialValue: true }));
    if (config.ai.enabled) config.ai.model = await pick('Modelo para planear (propone qué casos de uso reutilizar o crear)', current.ai.model);
    // Segundo modelo: solo escribe pruebas (hexgen test). Recibe código, así que conviene uno de código o MoE.
    const tests = { ...DEFAULT_TESTS, ...current.ai.tests };
    tests.model = await pick('Modelo para escribir pruebas unitarias (hexgen test)', tests.model);
    const thinkOptions = /gpt-oss/.test(tests.model)
      ? [
          { value: 'low', label: 'bajo', hint: 'recomendado en CPU' },
          { value: 'medium', label: 'medio' },
          { value: 'high', label: 'alto', hint: 'lento' },
        ]
      : [
          { value: false, label: 'sin razonamiento', hint: 'más rápido' },
          { value: true, label: 'con razonamiento' },
        ];
    tests.think = await ask(
      p.select({
        message: 'Razonamiento previo del modelo de pruebas',
        initialValue: thinkOptions.some((o) => o.value === tests.think) ? tests.think : thinkOptions[0].value,
        options: thinkOptions,
      }),
    );
    config.ai.tests = tests;
  } catch (error) {
    config.ai.enabled = false;
    p.log.warn(`Ollama no responde en ${host} (${error.message}). La IA queda desactivada; vuelve a correr "hexgen init" cuando esté arriba.`);
  }

  const file = saveConfig(cwd, config);
  p.outro(`Guardado en ${pc.cyan(path.relative(cwd, file))} · ${describeChoices(config.choices)}${config.ai.enabled ? ` · IA: ${config.ai.model}` : ''}${config.ai.tests?.model ? ` · pruebas: ${config.ai.tests.model}` : ''}`);
}

// ---------------------------------------------------------------- screen / usecase
async function create(cwd, command, initialName, args) {
  const { config, hasFile } = loadConfig(cwd);
  const project = createProject(cwd, config);
  const scan = scanProject(project, cwd, config);

  let raw;
  if (args.plan) {
    raw = JSON.parse(fs.readFileSync(path.resolve(args.plan), 'utf8'));
    if (command === 'usecase') raw.screen = null;
  } else {
    p.intro(pc.inverse(command === 'screen' ? ' hexgen · nueva pantalla ' : ' hexgen · casos de uso '));
    if (!hasFile) p.log.info(`Sin ${CONFIG_FILE}: uso valores detectados. Corre ${pc.cyan('hexgen init')} para fijarlos.`);
    raw =
      command === 'screen'
        ? await screenPrompts({ scan, config, initialName, useAi: !args.noAi })
        : await useCaseOnlyPrompts({ scan, config });
  }

  const plan = normalizePlan(raw, scan, config);
  const result = generate({ project, scan, plan, config, cwd });
  const rel = (f) => toPosix(path.relative(cwd, f));

  for (const w of result.warnings) p.log.warn(w);
  if (result.errors.length) {
    for (const e of result.errors) p.log.error(e);
    p.outro(pc.red('No se escribió nada.'));
    process.exitCode = 1;
    return;
  }

  const lines = result.changes.map((c) => `${c.action === 'create' ? pc.green('+ crear     ') : pc.yellow('~ modificar ')}${rel(c.file)}`);
  for (const s of result.skipped) lines.push(`${pc.dim('= ya existe  ' + rel(s) + ' (no se toca)')}`);
  p.note(lines.join('\n') || 'Sin cambios', `Plan · ${describeChoices(plan.choices)}`);

  if (args.dryRun) {
    p.outro(pc.dim('--dry-run: no se escribió nada.'));
    return;
  }
  if (!args.yes && !args.plan) {
    const ok = await ask(p.confirm({ message: '¿Escribir estos archivos?', initialValue: true }));
    if (!ok) return p.outro('No se escribió nada.');
  }

  await project.save();
  if (result.changes.length) {
    const fmt = runFormatter(cwd, plan.choices.format, result.changes.map((c) => c.file));
    if (fmt.missing) p.log.warn(`No se pudo correr ${fmt.name} (¿está instalado en el proyecto?).`);
    // biome check sale con error si quedan avisos de lint que no se corrigen solos
    else if (fmt.ran && !fmt.ok) p.log.warn(`${fmt.name} formateó los archivos pero dejó avisos. Revísalos con: npx ${fmt.command}`);
  }

  for (const n of result.notes) p.log.info(n);
  p.outro(pc.green(`Listo: ${result.changes.length} archivo(s).`) + pc.dim(' Siguiente: implementa las reglas de negocio en los casos de uso y revisa los adaptadores.'));
}

// ---------------------------------------------------------------- list
function list(cwd) {
  const { config } = loadConfig(cwd);
  const scan = scanProject(createProject(cwd, config), cwd, config);
  if (!scan.features.length) return console.log(pc.yellow(`No encontré features en ${config.paths.featuresDir}`));
  for (const f of scan.features) {
    console.log(`\n${pc.bold(f.name)} ${pc.dim(`(${f.useCases.length} casos de uso, composición: ${f.container.exists ? path.basename(f.container.file) : "no existe"})`)}`);
    for (const u of f.useCases) {
      const wired = u.wiredAs ? pc.green('●') : pc.yellow('○');
      const sig = `${u.input ? `(${u.input.typeText})` : '()'} → ${u.outputText}`;
      console.log(`  ${wired} ${u.className} ${pc.dim(sig)} ${pc.dim(u.kind)}${u.description ? `\n      ${pc.dim(u.description)}` : ''}`);
    }
  }
  console.log(`\n${pc.green('●')} conectado en la composición   ${pc.yellow('○')} sin conectar (hexgen lo conecta al reutilizarlo)\n`);
}

// ---------------------------------------------------------------- check
function check(cwd) {
  const { config } = loadConfig(cwd);
  const violations = checkBoundaries(cwd, config);
  if (!violations.length) {
    console.log(pc.green('✓ Sin violaciones de capas ni de fronteras entre features.'));
    return;
  }
  for (const v of violations) console.log(`${pc.red('✗')} ${v.file}:${v.line}\n    ${v.message}`);
  console.log(pc.red(`\n${violations.length} violación(es).`));
  process.exitCode = 1;
}

// ---------------------------------------------------------------- test
const DEFAULT_TESTS = DEFAULT_CONFIG.ai.tests;
const parseThink = (v) => (v === undefined ? undefined : v === 'false' ? false : v === 'true' ? true : v);

async function testCommand(cwd, query, args) {
  const { config } = loadConfig(cwd);
  const project = createProject(cwd, config);
  // Ayudantes de prueba compartidos (fakes, builders) fuera de las features
  const shared = toPosix(path.join(cwd, config.paths.sharedDir));
  project.addSourceFilesAtPaths([`${shared}/**/{test-support,testing,test-utils}/**/*.ts`, `${shared}/**/*{fake,fakes,mock,mocks}.ts`]);
  p.intro(pc.inverse(' hexgen test '));

  let targets;
  if (query) {
    const target = resolveTarget(project, cwd, config, query);
    if (!target) return p.cancel(`No encontré "${query}". Usa la ruta del archivo o el nombre de la clase.`);
    if (!target.kind) return p.cancel(`${target.rel}: ${target.reason}.`);
    if (target.tests.length) p.log.info(`${target.rel} ya tiene pruebas (${target.tests.map((t) => path.basename(t)).join(', ')}): solo se agregan los casos que falten.`);
    targets = [target];
  } else {
    const all = listTargets(project, cwd, config);
    if (args.missing) targets = all.filter((t) => !t.tests.length);
    else {
      const picked = await ask(
        p.multiselect({
          message: 'Archivos a probar (marcados: los que no tienen prueba)',
          options: all.map((t, i) => ({ value: i, label: t.rel, hint: `${t.kind}${t.tests.length ? ' · ya tiene prueba' : ''}` })),
          initialValues: all.map((t, i) => (t.tests.length ? null : i)).filter((i) => i !== null),
          required: true,
        }),
      );
      targets = picked.map((i) => all[i]);
    }
    if (!targets.length) return p.outro(pc.green('Todos los archivos con lógica ya tienen prueba.'));
  }

  const tests = config.ai.tests ?? {};
  const model = args.model ?? tests.model;
  const think = parseThink(args.think) ?? tests.think;
  const attempts = Number(args.attempts ?? tests.attempts ?? 3);
  const useAi = !args.noAi;

  if (useAi && !args.dryRun) {
    // hexgen test envía código fuente al modelo: solo a un Ollama en esta máquina.
    if (!isLocalHost(config.ai.host) && !config.ai.allowRemoteHost) {
      return p.cancel(`El host de Ollama (${config.ai.host}) no es local. hexgen test envía código fuente; usa un Ollama en esta máquina o pon "ai.allowRemoteHost": true si ese servidor es tuyo.`);
    }
    try {
      const models = await listOllamaModels(config.ai.host);
      if (!models.some((m) => m.name === model || m.name === `${model}:latest`)) {
        return p.cancel(`El modelo "${model}" no está descargado. Disponibles: ${models.map((m) => m.name).join(', ')}`);
      }
    } catch (error) {
      return p.cancel(`Ollama no responde en ${config.ai.host} (${error.message}). Usa --no-ai para escribir solo el esqueleto.`);
    }
    p.log.info(`Modelo de pruebas: ${pc.cyan(model)}${think === undefined ? '' : ` · razonamiento: ${think}`} · se envía el archivo, los tipos que usa y los ayudantes de prueba a ${config.ai.host} (local)`);
  }

  const summary = [];
  for (const target of targets) {
    const info = analyzeFile(project, cwd, config, target);
    const rel = toPosix(path.relative(cwd, info.testFile));
    if (args.dryRun) {
      const { buildMessages } = await import('./testgen.mjs');
      for (const m of buildMessages(info, cwd)) console.log(`\n----- ${m.role} -----\n${m.content}`);
      continue;
    }
    if (!useAi) {
      if (info.existing) {
        summary.push(`${pc.dim('–')} ${target.rel}: ya tiene prueba`);
        continue;
      }
      const { errors } = writeSkeleton(project, info);
      runFormatter(cwd, config.choices.format, [info.testFile]);
      summary.push(`${errors.length ? pc.yellow('!') : pc.green('✓')} ${rel}: esqueleto con ${info.behaviors.length} it.todo${errors.length ? ` (revisa tipos: ${errors[0]})` : ''}`);
      continue;
    }
    const s = p.spinner();
    s.start(`${target.rel}`);
    try {
      const result = await generateTest({
        project,
        cwd,
        config,
        info,
        model,
        think,
        attempts,
        hooks: { progress: (text) => s.message(`${target.rel} · ${text}`), log: (text) => p.log.message(pc.dim(text)) },
      });
      if (result.status === 'ok') {
        s.stop(`${pc.green('✓')} ${rel}: ${result.tests} prueba(s) pasan · intento ${result.attempt} · ${result.secs} s`);
        for (const d of result.dropped ?? []) p.log.warn(`Descartada porque el código hace otra cosa: "${d.name}"${d.reason ? `\n  ${d.reason}` : ''}\n  Revísala: puede ser un error del modelo o un bug real.`);
        summary.push(`${pc.green('✓')} ${rel}${result.dropped?.length ? pc.yellow(` (${result.dropped.length} descartada(s))`) : ''}`);
      } else if (result.status === 'nothing') {
        s.stop(`${pc.dim('–')} ${target.rel}: el modelo no encontró casos que falten`);
        summary.push(`${pc.dim('–')} ${target.rel}: sin casos nuevos`);
      } else {
        s.stop(`${pc.red('✗')} ${target.rel}: no pasó en ${attempts} intento(s)`, 1);
        for (const problem of result.problems ?? []) p.log.warn(problem.split('\n').slice(0, 8).join('\n'));
        if (result.draft) p.log.info(`Último intento guardado como borrador: ${toPosix(path.relative(cwd, result.draft))}`);
        summary.push(`${pc.red('✗')} ${target.rel}`);
      }
    } catch (error) {
      s.stop(`${pc.red('✗')} ${target.rel}: ${error.message}`, 1);
      summary.push(`${pc.red('✗')} ${target.rel}: ${error.message}`);
    }
  }
  const gitignore = path.join(cwd, '.gitignore');
  if (fs.existsSync(path.join(cwd, '.hexgen')) && !(fs.existsSync(gitignore) && /^\/?\.hexgen\/?$/m.test(fs.readFileSync(gitignore, 'utf8')))) {
    p.log.info('Los borradores quedan en .hexgen/: agrégalo a tu .gitignore.');
  }
  if (summary.length > 1) p.note(summary.join('\n'), 'Resumen');
  else if (summary.length && !useAi) p.log.message(summary[0]);
  p.outro(args.dryRun ? pc.dim('--dry-run: no se envió ni se escribió nada.') : 'Listo. Revisa las pruebas: pasan, pero tú decides si describen el comportamiento correcto.');
}

export { CHOICES };
