// Utilidades de nombres: "Configuración de usuario" -> ConfiguracionDeUsuario / configuracionDeUsuario / configuracion-de-usuario

export function words(input) {
  return String(input)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // quita acentos
    .replace(/ñ/gi, 'n')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // camelCase -> camel Case
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);

export const pascal = (s) => words(s).map(cap).join('');
export const camel = (s) => {
  const p = pascal(s);
  return p.charAt(0).toLowerCase() + p.slice(1);
};
export const kebab = (s) => words(s).join('-');

/**
 * Nombre de archivo (sin extensión) según la convención del proyecto.
 *
 *  naming "kebab" (predeterminada): kebab-case con el rol separado por un punto.
 *    entity     UserSettings                -> user-settings
 *    port       UserSettingsRepository      -> user-settings.repository
 *    adapter    HttpUserSettingsRepository  -> http-user-settings.repository
 *    useCase    UpdateUserSettings(UseCase) -> update-user-settings.use-case
 *    component  ConfiguracionScreen         -> configuracion-screen
 *    provider   QueryProvider               -> query.provider
 *  naming "pascal": el nombre del tipo tal cual (UserSettingsRepository, UpdateUserSettingsUseCase...).
 */
export function fileBase(kind, name, naming = 'kebab', { useCaseSuffix = 'UseCase' } = {}) {
  if (naming === 'pascal') return name;
  if (kind === 'entity' || kind === 'component') return kebab(name);
  if (kind === 'useCase') {
    const base = useCaseSuffix && name.endsWith(useCaseSuffix) ? name.slice(0, -useCaseSuffix.length) : name;
    return `${kebab(base)}.use-case`;
  }
  // port, adapter, provider...: el último término del nombre es el rol
  const w = words(name);
  return w.length < 2 ? w.join('') : `${w.slice(0, -1).join('-')}.${w.at(-1)}`;
}

/** "UpdateUserSettings" -> "Update" */
export const verbOf = (name) => pascal(name).match(/^[A-Z][a-z0-9]*/)?.[0] ?? '';

const QUERY_VERBS = ['Get', 'List', 'Find', 'Search', 'Fetch', 'Load', 'Read', 'Count', 'Check', 'Obtener', 'Listar', 'Buscar'];

/** Deduce si un caso de uso es de lectura (query) o de escritura (command) por su verbo. */
export function inferKind(useCaseName) {
  return QUERY_VERBS.includes(verbOf(useCaseName)) ? 'query' : 'command';
}

/** Deduce el nombre del método del repositorio a partir del verbo del caso de uso. */
export function inferRepositoryMethod(useCaseName, entityName) {
  const verb = verbOf(useCaseName);
  const rest = pascal(useCaseName).slice(verb.length);
  const map = { Get: 'find', Find: 'find', Fetch: 'find', Load: 'find', List: 'findAll', Search: 'search', Create: 'create', Add: 'create', Register: 'create', Update: 'update', Edit: 'update', Save: 'save', Delete: 'delete', Remove: 'delete' };
  const base = map[verb] ?? camel(verb);
  // GetUserSettings + entidad UserSettings -> find ; GetUserSettingsById -> findById
  const suffix = rest.startsWith(pascal(entityName)) ? rest.slice(pascal(entityName).length) : '';
  return base + (/^[A-Z]/.test(suffix) ? suffix : '');
}

/** Deduce la salida por defecto: lista para List/Search, void para Delete, entidad para lo demás. */
export function inferOutput(useCaseName) {
  const verb = verbOf(useCaseName);
  if (['List', 'Search'].includes(verb)) return 'entity[]';
  if (['Delete', 'Remove', 'Logout'].includes(verb)) return 'void';
  return 'entity';
}

/** "language:string, notifications:boolean, age?:number" -> [{name, type, optional}] */
export function parseFields(text) {
  if (!text) return [];
  if (Array.isArray(text)) return text.map(normalizeField).filter(Boolean);
  return String(text)
    .split(/[,;\n]+/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [rawName, rawType = 'string'] = chunk.split(':').map((s) => s.trim());
      return normalizeField({ name: rawName, type: rawType });
    })
    .filter(Boolean);
}

const FIELD_TYPES = ['string', 'number', 'boolean'];

export function normalizeField(field) {
  if (!field || !field.name) return null;
  let name = String(field.name).trim();
  let optional = Boolean(field.optional);
  if (name.endsWith('?')) {
    optional = true;
    name = name.slice(0, -1);
  }
  const type = String(field.type ?? 'string').toLowerCase().trim();
  return { name: camel(name), type: FIELD_TYPES.includes(type) ? type : 'string', optional };
}

export const fieldsToText = (fields) => fields.map((f) => `${f.name}${f.optional ? '?' : ''}:${f.type}`).join(', ');
