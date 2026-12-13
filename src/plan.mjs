// Normaliza un "plan" (venga de los prompts, de la IA o de un JSON) a una forma única que consume el generador.
//
// Plan de entrada (todo opcional salvo lo marcado):
// {
//   "feature": "settings",                         // * feature destino de la pantalla y de los casos de uso nuevos
//   "screen": { "name": "Configuración", "route": "/configuracion" },   // null/omitido = solo casos de uso
//   "choices": { "dataLayer": "server-actions", ... },                   // sobrescribe la config para esta corrida
//   "reuse": ["users/GetCurrentUserUseCase"],
//   "create": [{
//     "name": "UpdateUserSettings", "kind": "command", "description": "...",
//     "entity": "UserSettings", "entityFields": "language:string, notifications:boolean",
//     "repository": "UserSettingsRepository", "method": "update",
//     "input": "language:string, notifications:boolean", "output": "entity" | "entity[]" | "void"
//   }]
// }
import { camel, inferKind, inferOutput, inferRepositoryMethod, kebab, parseFields, pascal, verbOf } from './naming.mjs';

const nameOf = (v) => (v && typeof v === 'object' ? v.name : v) ?? '';

export function defaultEntityFor(useCaseName) {
  const verb = verbOf(useCaseName);
  let rest = pascal(useCaseName).slice(verb.length).replace(/By[A-Z]\w*$/, '');
  if (['List', 'Search'].includes(verb) && /[^s]s$/.test(rest)) rest = rest.slice(0, -1);
  return rest || pascal(useCaseName);
}

export function normalizePlan(raw, scan, config) {
  const errors = [];
  const warnings = [];
  const feature = kebab(raw.feature ?? '');
  if (!feature) errors.push('Falta "feature".');
  const choices = { ...config.choices, ...(raw.choices ?? {}) };
  const suffix = config.useCaseSuffix ?? '';
  const existingFeature = scan.feature(feature);

  const screen = raw.screen?.name
    ? {
        name: String(raw.screen.name).trim(),
        pascal: pascal(raw.screen.name),
        kebab: kebab(raw.screen.name),
        route: normalizeRoute(raw.screen.route ?? `/${kebab(raw.screen.name)}`),
      }
    : null;

  const reuse = [];
  for (const id of raw.reuse ?? []) {
    const uc = scan.findUseCase(id);
    if (!uc) warnings.push(`El caso de uso "${id}" no existe; se ignora.`);
    else if (!reuse.includes(uc)) reuse.push(uc);
  }

  const create = [];
  for (const item of raw.create ?? []) {
    if (!item?.name) continue;
    const baseName = pascal(String(item.name).replace(new RegExp(`${suffix}$`), ''));
    const className = baseName + suffix;
    if (existingFeature?.useCases.some((u) => u.className === className) || create.some((c) => c.className === className)) {
      warnings.push(`"${className}" ya existe en "${feature}"; se reutiliza en lugar de crearlo.`);
      const found = scan.findUseCase(`${feature}/${className}`);
      if (found && !reuse.includes(found)) reuse.push(found);
      continue;
    }
    const entityName = pascal(nameOf(item.entity)) || defaultEntityFor(baseName);
    const entityExists = existingFeature?.entities.some((e) => e.name === entityName) ?? false;
    const repositoryName = pascal(nameOf(item.repository)) || `${entityName}Repository`;
    const repositoryExists = existingFeature?.repositories.some((r) => r.name === repositoryName) ?? false;
    const input = parseFields(item.input);
    const output = ['entity', 'entity[]', 'void'].includes(item.output) ? item.output : inferOutput(baseName);
    const pendingEntity = create.find((c) => c.entity.name === entityName && c.entity.isNew);
    const elsewhere = !entityExists && !pendingEntity && scan.features.find((f) => f.name !== feature && f.entities.some((e) => e.name === entityName));
    if (elsewhere) warnings.push(`La entidad ${entityName} ya existe en "${elsewhere.name}"; se creará otra distinta en "${feature}". ¿Seguro que es el mismo concepto?`);
    create.push({
      isNew: true,
      feature,
      baseName,
      className,
      kind: item.kind === 'query' || item.kind === 'command' ? item.kind : inferKind(baseName),
      description: item.description ?? '',
      entity: {
        name: entityName,
        isNew: !entityExists && !pendingEntity,
        fields: pendingEntity ? pendingEntity.entity.fields : parseFields(item.entityFields ?? item.entity?.fields),
      },
      repository: { name: repositoryName, isNew: !repositoryExists && !create.some((c) => c.repository.name === repositoryName) },
      method: camel(item.method || inferRepositoryMethod(baseName, entityName)),
      input,
      paramsType: input.length ? `${baseName}Params` : null,
      output,
      adapters: { http: `Http${repositoryName}`, inMemory: `InMemory${repositoryName}` },
    });
  }

  // Un mismo método no puede repetirse en un puerto con firmas distintas.
  const seen = new Map();
  for (const uc of create) {
    const key = `${uc.repository.name}.${uc.method}`;
    if (seen.has(key)) errors.push(`${seen.get(key)} y ${uc.className} usan el mismo método ${key}. Cambia "method" en alguno.`);
    seen.set(key, uc.className);
  }

  if (screen && reuse.length + create.length === 0) warnings.push('La pantalla no usa ningún caso de uso.');
  return { feature, screen, choices, reuse, create, errors, warnings };
}

function normalizeRoute(route) {
  const clean = String(route).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return clean.startsWith('/') ? clean || '/' : `/${clean}`;
}
