// Plantillas de domain / application / infrastructure.
// Cada función recibe datos ya normalizados y rutas de import ya calculadas.
import { camel, kebab } from '../naming.mjs';

const tsType = (f) => f.type;
const fieldLine = (f) => `  ${f.name}${f.optional ? '?' : ''}: ${tsType(f)};`;

export const outputType = (uc) =>
  uc.output === 'void' ? 'void' : uc.output === 'entity[]' ? `${uc.entity.name}[]` : uc.entity.name;

export function entityFile(entity) {
  const fields = entity.fields.length ? entity.fields : [{ name: 'id', type: 'string' }];
  return `export interface ${entity.name} {
${fields.map(fieldLine).join('\n')}
}
`;
}

export const paramsTypeText = (uc) => `{
${uc.input.map(fieldLine).join('\n')}
}`;

export const portMethodSignature = (uc) =>
  `${uc.method}(${uc.paramsType ? `params: ${uc.paramsType}` : ''}): Promise<${outputType(uc)}>`;

export function portFile(uc, imports) {
  return `import type { ${uc.entity.name} } from '${imports.entity}';

/**
 * Puerto (interfaz) que necesita la capa de aplicación.
 * La infraestructura lo implementa; el dominio no sabe cómo.
 */
export interface ${uc.repository.name} {
}
`;
}

export function useCaseFile(uc, imports) {
  const repoVar = camel(uc.repository.name);
  const portImports = [uc.repository.name, uc.paramsType].filter(Boolean).join(', ');
  const needsEntity = uc.output !== 'void';
  return `import type { ${portImports} } from '${imports.repository}';
${needsEntity ? `import type { ${uc.entity.name} } from '${imports.entity}';\n` : ''}
/** ${uc.description || uc.baseName} */
export class ${uc.className} {
  constructor(private readonly ${repoVar}: ${uc.repository.name}) {}

  async execute(${uc.paramsType ? `input: ${uc.paramsType}` : ''}): Promise<${outputType(uc)}> {
    // Las reglas de negocio van aquí, antes o después de llamar al puerto.
    return this.${repoVar}.${uc.method}(${uc.paramsType ? 'input' : ''});
  }
}
`;
}

const sampleValue = (f) => (f.type === 'number' ? '1' : f.type === 'boolean' ? 'true' : `'${f.name}'`);

export function useCaseTestFile(uc, imports, framework) {
  const fn = framework === 'jest' ? 'jest.fn()' : 'vi.fn()';
  const header = framework === 'jest' ? '' : `import { describe, expect, it, vi } from 'vitest';\n`;
  const inputLiteral = uc.paramsType ? `{ ${uc.input.map((f) => `${f.name}: ${sampleValue(f)}`).join(', ')} }` : null;
  return `${header}import type { ${uc.repository.name} } from '${imports.repository}';
import { ${uc.className} } from '${imports.useCase}';

describe('${uc.className}', () => {
  it('delega en ${uc.repository.name}.${uc.method}', async () => {
    const ${uc.method} = ${fn}.mockResolvedValue(undefined);
    const repository = { ${uc.method} } as unknown as ${uc.repository.name};
    const useCase = new ${uc.className}(repository);
${inputLiteral ? `    const input = ${inputLiteral};\n\n    await useCase.execute(input);\n\n    expect(${uc.method}).toHaveBeenCalledWith(input);` : `\n    await useCase.execute();\n\n    expect(${uc.method}).toHaveBeenCalledTimes(1);`}
  });
});
`;
}

// ---------- Adaptadores ----------

export function httpVerb(method) {
  if (/^(find|get|search|list|count|fetch|load|read)/.test(method)) return 'GET';
  if (/^(update|edit|save)/.test(method)) return 'PUT';
  if (/^(delete|remove)/.test(method)) return 'DELETE';
  return 'POST';
}

/** Cuerpo de un método HTTP. `hasHelpers` indica si la clase tiene request()/query() generados. */
export function httpMethodBody(uc, hasHelpers) {
  if (!hasHelpers) return `throw new Error('TODO: implementar ${uc.repository.name}.${uc.method}');`;
  const verb = httpVerb(uc.method);
  const resource = `/${kebab(uc.entity.name)}`;
  const type = outputType(uc);
  if (verb === 'GET' || verb === 'DELETE') {
    const url = uc.paramsType ? `\`${resource}\${this.query(params)}\`` : `'${resource}'`;
    return `return this.request<${type}>('${verb}', ${url});`;
  }
  return `return this.request<${type}>('${verb}', '${resource}'${uc.paramsType ? ', params' : ''});`;
}

export function httpAdapterFile(uc, imports) {
  return `import type { ${uc.repository.name} } from '${imports.repository}';
import type { ${uc.entity.name} } from '${imports.entity}';

/** Adaptador HTTP: implementa el puerto consumiendo la API (API_BASE_URL). */
export class ${uc.adapters.http} implements ${uc.repository.name} {
  constructor(private readonly baseUrl: string = process.env.API_BASE_URL ?? '') {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(\`\${this.baseUrl}\${path}\`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(\`\${method} \${path} respondió \${response.status}\`);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  private query(params: object): string {
    const entries = Object.entries(params)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]);
    const search = new URLSearchParams(entries).toString();
    return search ? \`?\${search}\` : '';
  }
}
`;
}

/** Cuerpo de un método en memoria. `hasHelpers` indica si la clase tiene items/matches generados. */
export function inMemoryMethodBody(uc, hasHelpers) {
  const E = uc.entity.name;
  const p = uc.paramsType ? 'params' : null;
  const todo = `throw new Error('TODO: implementar ${uc.repository.name}.${uc.method} en memoria');`;
  if (!hasHelpers) return todo;
  const m = uc.method;
  if (uc.output === 'entity[]') {
    return p ? `return this.items.filter((item) => this.matches(item, params));` : `return [...this.items];`;
  }
  if (/^(create|add|register)/.test(m) && uc.output === 'entity') {
    const hasId = uc.entity.fields.some((f) => f.name === 'id');
    return `const item = { ${hasId ? 'id: crypto.randomUUID(), ' : ''}${p ? '...params ' : ''}} as unknown as ${E};
this.items.push(item);
return item;`;
  }
  if (/^(update|edit|save)/.test(m)) {
    return `const id = ${p ? `(params as Record<string, unknown>).id` : 'undefined'};
const index = id === undefined ? 0 : this.items.findIndex((item) => (item as unknown as Record<string, unknown>).id === id);
const updated = { ...(this.items[index] ?? {}), ${p ? '...params ' : ''}} as unknown as ${E};
if (index >= 0 && this.items[index]) this.items[index] = updated;
else this.items.push(updated);
${uc.output === 'void' ? '' : 'return updated;'}`.trim();
  }
  if (/^(delete|remove)/.test(m) && uc.output === 'void') {
    return p ? `this.items = this.items.filter((item) => !this.matches(item, params));` : `this.items = [];`;
  }
  if (uc.output === 'entity') {
    return `const item = ${p ? 'this.items.find((item) => this.matches(item, params))' : 'this.items[0]'};
if (!item) throw new Error('${E} no encontrado');
return item;`;
  }
  return todo;
}

export function inMemoryAdapterFile(uc, imports) {
  const E = uc.entity.name;
  return `import type { ${uc.repository.name} } from '${imports.repository}';
import type { ${E} } from '${imports.entity}';

/** Adaptador en memoria: útil para pruebas y para prototipar sin backend. */
export class ${uc.adapters.inMemory} implements ${uc.repository.name} {
  constructor(private items: ${E}[] = []) {}

  private matches(item: ${E}, criteria: object): boolean {
    const record = item as unknown as Record<string, unknown>;
    return Object.entries(criteria).every(([key, value]) => value === undefined || record[key] === value);
  }
}
`;
}

export function containerFile(varName, featureName) {
  return `// Composition root del feature "${featureName}": aquí se conectan los puertos con sus adaptadores.
// Generado por hexgen; puedes editarlo, hexgen solo agrega lo que falta.

export const ${varName} = {};
`;
}

export function publicApiFile(featureName, { serverOnly = false } = {}) {
  return `// API pública del feature "${featureName}". Otros features solo deben importar desde aquí.

${serverOnly ? "import 'server-only';\n" : ''}`;
}

export function compositionFile(featureName, { serverOnly = false } = {}) {
  return `// Composition root del feature "${featureName}": cada función arma un caso de uso con sus adaptadores.
// Generado por hexgen; puedes editarlo, hexgen solo agrega lo que falta.

${serverOnly ? "import 'server-only';\n" : ''}`;
}
