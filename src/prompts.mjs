import * as p from '@clack/prompts';
import pc from 'picocolors';
import { CHOICES, describeChoices } from './config.mjs';
import { inferKind, inferOutput, inferRepositoryMethod, kebab, pascal } from './naming.mjs';
import { defaultEntityFor } from './plan.mjs';
import { catalogForAi } from './scanner.mjs';
import { proposePlan } from './ai.mjs';

/** Envuelve un prompt: si el usuario cancela (Ctrl+C / Esc) sale limpio. */
export async function ask(promise) {
  const value = await promise;
  if (p.isCancel(value)) {
    p.cancel('Cancelado. No se escribió nada.');
    process.exit(0);
  }
  return value;
}

/** Recorre todas las opciones de CHOICES con el valor actual preseleccionado. */
export async function customizeChoices(current) {
  const out = { ...current };
  for (const choice of CHOICES) {
    out[choice.key] = await ask(
      p.select({
        message: choice.label,
        initialValue: current[choice.key],
        options: choice.options.map((o) => ({
          value: o.value,
          label: o.value === choice.default ? `${o.label} ${pc.dim('(predeterminado)')}` : o.label,
          hint: o.hint,
        })),
      }),
    );
  }
  return out;
}

const required = (v) => (!v || !String(v).trim() ? 'Requerido' : undefined);

/** Preguntas para UN caso de uso nuevo. `initial` permite editar una propuesta de la IA. */
export async function useCasePrompts({ scan, feature, pending = [], initial = {} }) {
  const featureScan = scan.feature(feature);
  const knownEntities = [...new Set([...(featureScan?.entities.map((e) => e.name) ?? []), ...pending.map((c) => pascal(c.entity ?? defaultEntityFor(c.name)))])];
  const knownPorts = [...new Set([...(featureScan?.repositories.map((r) => r.name) ?? []), ...pending.map((c) => c.repository).filter(Boolean)])];

  const name = pascal(
    await ask(p.text({ message: 'Nombre del caso de uso (verbo primero, sin "UseCase")', placeholder: 'UpdateUserSettings', initialValue: initial.name ?? '', validate: required })),
  );
  const kind = await ask(
    p.select({
      message: 'Tipo',
      initialValue: initial.kind ?? inferKind(name),
      options: [
        { value: 'query', label: 'Query', hint: 'solo lee datos' },
        { value: 'command', label: 'Command', hint: 'modifica datos' },
      ],
    }),
  );
  const description = await ask(p.text({ message: 'Descripción corta (opcional)', initialValue: initial.description ?? '', placeholder: 'Actualiza el idioma y las notificaciones' }));
  const entity = pascal(
    await ask(
      p.text({
        message: `Entidad de dominio${knownEntities.length ? pc.dim(` (existentes: ${knownEntities.join(', ')})`) : ''}`,
        initialValue: initial.entity ?? defaultEntityFor(name),
        validate: required,
      }),
    ),
  );
  let entityFields = '';
  if (!knownEntities.includes(entity)) {
    entityFields = await ask(
      p.text({ message: `Propiedades de la entidad nueva ${entity}`, initialValue: initial.entityFields || 'id:string', placeholder: 'id:string, language:string, notifications:boolean' }),
    );
  }
  const repository = pascal(
    await ask(
      p.text({
        message: `Puerto (repositorio)${knownPorts.length ? pc.dim(` (existentes: ${knownPorts.join(', ')})`) : ''}`,
        initialValue: initial.repository ?? `${entity}Repository`,
        validate: required,
      }),
    ),
  );
  const method = await ask(p.text({ message: `Método en ${repository}`, initialValue: initial.method ?? inferRepositoryMethod(name, entity), validate: required }));
  const input = await ask(
    p.text({ message: 'Entrada de execute() (vacío = sin parámetros)', initialValue: initial.input ?? '', placeholder: 'language:string, notifications:boolean, page?:number' }),
  );
  const output = await ask(
    p.select({
      message: 'Salida',
      initialValue: initial.output ?? inferOutput(name),
      options: [
        { value: 'entity', label: entity },
        { value: 'entity[]', label: `${entity}[]` },
        { value: 'void', label: 'void' },
      ],
    }),
  );
  return { name, kind, description, entity, entityFields, repository, method, input, output };
}

const describeProposal = (c) =>
  `${pc.bold(c.name)} ${pc.dim(`(${c.kind})`)} → ${c.entity ?? '?'}${c.input ? pc.dim(`  input: ${c.input}`) : ''}\n  ${pc.dim(c.reason || c.description)}`;

/** Flujo completo de "nueva pantalla". Devuelve un plan crudo para normalizePlan(). */
export async function screenPrompts({ scan, config, initialName, useAi = true }) {
  const name = await ask(p.text({ message: 'Nombre de la pantalla', placeholder: 'Configuración', initialValue: initialName ?? '', validate: required }));

  const NEW = '__new__';
  let feature = await ask(
    p.select({
      message: '¿En qué feature vive la pantalla?',
      options: [
        ...scan.features.map((f) => ({ value: f.name, label: f.name, hint: `${f.useCases.length} casos de uso` })),
        { value: NEW, label: '+ Crear feature nuevo' },
      ],
    }),
  );
  if (feature === NEW) {
    feature = kebab(await ask(p.text({ message: 'Nombre del feature (carpeta)', initialValue: kebab(name), validate: required })));
  }

  const route = await ask(
    p.text({ message: `Ruta ${pc.dim('(puedes usar grupos, p. ej. /(dashboard)/configuracion)')}`, initialValue: `/${kebab(name)}`, validate: required }),
  );

  const mode = await ask(
    p.select({
      message: 'Opciones técnicas',
      options: [
        { value: 'default', label: 'Usar las del proyecto', hint: describeChoices(config.choices) },
        { value: 'custom', label: 'Personalizar para esta pantalla' },
      ],
    }),
  );
  const choices = mode === 'custom' ? await customizeChoices(config.choices) : { ...config.choices };

  // --- IA local (opcional) ---
  let ai = null;
  if (config.ai.enabled && useAi) {
    const wants = await ask(p.confirm({ message: `¿Pedir a la IA local (${config.ai.model}) que proponga los casos de uso?`, initialValue: true }));
    if (wants) {
      const description = await ask(
        p.text({ message: 'Describe qué hace la pantalla', placeholder: 'El usuario ve su perfil, cambia idioma y notificaciones, y puede cerrar sesión', validate: required }),
      );
      const s = p.spinner();
      s.start(`Consultando ${config.ai.model} (solo se envían nombres y firmas)…`);
      try {
        ai = await proposePlan({ ai: config.ai, screenName: name, description, feature, catalog: catalogForAi(scan), scan });
        s.stop(`La IA propone reutilizar ${ai.reuse.length} y crear ${ai.create.length} caso(s) de uso`);
      } catch (error) {
        s.stop(pc.yellow(`No se pudo usar la IA: ${error.message}. Sigue de forma manual.`));
      }
    }
  }

  // --- Reutilizar existentes ---
  let reuse = [];
  if (scan.useCases.length) {
    const aiReasons = new Map((ai?.reuse ?? []).map((r) => [r.id, r.reason]));
    const options = Object.fromEntries(
      scan.features
        .filter((f) => f.useCases.length)
        .map((f) => [
          f.name,
          f.useCases.map((u) => ({
            value: u.id,
            label: `${u.className}${u.wiredAs ? '' : pc.dim(' (sin conectar)')}`,
            hint: aiReasons.has(u.id) ? `IA: ${aiReasons.get(u.id)}` : u.description || u.kind,
          })),
        ]),
    );
    reuse = await ask(
      p.groupMultiselect({
        message: `Casos de uso existentes a reutilizar ${pc.dim('(espacio marca, enter confirma)')}`,
        options,
        initialValues: [...aiReasons.keys()],
        required: false,
        selectableGroups: false,
      }),
    );
  }

  // --- Nuevos propuestos por la IA ---
  const create = [];
  if (ai?.create.length) {
    p.note(ai.create.map(describeProposal).join('\n'), 'Casos de uso nuevos propuestos por la IA');
    const picked = await ask(
      p.multiselect({
        message: '¿Cuáles creo?',
        options: ai.create.map((c, i) => ({ value: i, label: c.name, hint: c.kind })),
        initialValues: ai.create.map((_, i) => i),
        required: false,
      }),
    );
    for (const i of picked) {
      const proposal = ai.create[i];
      const edit = await ask(p.confirm({ message: `¿Ajustar ${proposal.name} antes de generarlo?`, initialValue: false }));
      create.push(edit ? await useCasePrompts({ scan, feature, pending: create, initial: proposal }) : proposal);
    }
  }

  // --- Nuevos manuales ---
  while (
    await ask(
      p.confirm({
        message: create.length ? '¿Agregar otro caso de uso nuevo?' : '¿Crear un caso de uso nuevo?',
        initialValue: create.length === 0 && reuse.length === 0,
      }),
    )
  ) {
    create.push(await useCasePrompts({ scan, feature, pending: create }));
  }

  return { feature, screen: { name, route }, choices, reuse, create };
}

/** Flujo "solo casos de uso" (sin pantalla). */
export async function useCaseOnlyPrompts({ scan, config }) {
  const NEW = '__new__';
  let feature = await ask(
    p.select({
      message: 'Feature',
      options: [...scan.features.map((f) => ({ value: f.name, label: f.name })), { value: NEW, label: '+ Crear feature nuevo' }],
    }),
  );
  if (feature === NEW) feature = kebab(await ask(p.text({ message: 'Nombre del feature (carpeta)', validate: required })));
  const mode = await ask(
    p.select({
      message: 'Opciones técnicas',
      options: [
        { value: 'default', label: 'Usar las del proyecto', hint: describeChoices(config.choices) },
        { value: 'custom', label: 'Personalizar' },
      ],
    }),
  );
  const choices = mode === 'custom' ? await customizeChoices(config.choices) : { ...config.choices };
  const create = [];
  do {
    create.push(await useCasePrompts({ scan, feature, pending: create }));
  } while (await ask(p.confirm({ message: '¿Agregar otro caso de uso?', initialValue: false })));
  return { feature, screen: null, choices, reuse: [], create };
}
