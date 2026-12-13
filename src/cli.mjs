import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { CHOICES, CONFIG_FILE, describeChoices, detectProjectDefaults, loadConfig, saveConfig } from './config.mjs';
import { createProject, scanProject, toPosix } from './scanner.mjs';
import { normalizePlan } from './plan.mjs';
import { generate } from './generator.mjs';
import { ask, customizeChoices, screenPrompts, useCaseOnlyPrompts } from './prompts.mjs';
import { listOllamaModels } from './ai.mjs';
import { checkBoundaries } from './check.mjs';

const HELP = `
${pc.bold('hexgen')} — genera pantallas y casos de uso con arquitectura hexagonal en Next.js

${pc.bold('Uso')}
  hexgen                      menú interactivo
  hexgen init                 configura el proyecto (opciones predeterminadas, IA local)
  hexgen screen [Nombre]      nueva pantalla: reutiliza o crea casos de uso y la conecta
  hexgen usecase              solo casos de uso (sin pantalla)
  hexgen list                 lista casos de uso por feature y si están conectados
  hexgen check                valida fronteras entre capas y features (útil en CI)

${pc.bold('Opciones')}
  --plan <archivo.json>       no interactivo: genera a partir de un plan
  --dry-run                   muestra qué haría sin escribir nada
  --yes                       no pide confirmación final
  --no-ai                     no ofrece la IA local en esta corrida
  --cwd <carpeta>             raíz del proyecto Next.js (por defecto, la actual)
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--plan' || a === '--cwd') args[a.slice(2)] = argv[++i];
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

  p.log.step('Opciones predeterminadas (se pueden cambiar en cada pantalla)');
  config.choices = await customizeChoices({ ...detected.choices, ...current.choices });

  // IA local
  const host = await ask(p.text({ message: 'Host de Ollama', initialValue: current.ai.host }));
  config.ai.host = host;
  try {
    const models = await listOllamaModels(host);
    if (!models.length) throw new Error('no hay modelos descargados');
    config.ai.enabled = await ask(p.confirm({ message: '¿Activar la IA local para proponer casos de uso?', initialValue: true }));
    if (config.ai.enabled) {
      config.ai.model = await ask(
        p.select({
          message: 'Modelo',
          initialValue: models.some((m) => m.name === current.ai.model) ? current.ai.model : models[0].name,
          options: models.map((m) => ({ value: m.name, label: m.name, hint: m.size })),
        }),
      );
    }
  } catch (error) {
    config.ai.enabled = false;
    p.log.warn(`Ollama no responde en ${host} (${error.message}). La IA queda desactivada; vuelve a correr "hexgen init" cuando esté arriba.`);
  }

  const file = saveConfig(cwd, config);
  p.outro(`Guardado en ${pc.cyan(path.relative(cwd, file))} · ${describeChoices(config.choices)}${config.ai.enabled ? ` · IA: ${config.ai.model}` : ''}`);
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
  if (plan.choices.format === 'prettier' && result.changes.length) {
    const r = spawnSync('npx', ['--no-install', 'prettier', '--write', ...result.changes.map((c) => c.file)], { cwd, shell: process.platform === 'win32', stdio: 'ignore' });
    if (r.status !== 0) p.log.warn('No se pudo correr prettier (¿está instalado en el proyecto?).');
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
    console.log(`\n${pc.bold(f.name)} ${pc.dim(`(${f.useCases.length} casos de uso, container: ${f.container.exists ? f.container.varName : 'no existe'})`)}`);
    for (const u of f.useCases) {
      const wired = u.wiredAs ? pc.green('●') : pc.yellow('○');
      const sig = `${u.input ? `(${u.input.typeText})` : '()'} → ${u.outputText}`;
      console.log(`  ${wired} ${u.className} ${pc.dim(sig)} ${pc.dim(u.kind)}${u.description ? `\n      ${pc.dim(u.description)}` : ''}`);
    }
  }
  console.log(`\n${pc.green('●')} conectado en el container   ${pc.yellow('○')} sin conectar (hexgen lo conecta al reutilizarlo)\n`);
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

export { CHOICES };
