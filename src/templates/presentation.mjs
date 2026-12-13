// Plantillas de presentación para Next.js (App Router).
// Un "binding" describe un caso de uso usado por la pantalla (nuevo o reutilizado):
// { className, key, importName, useCaseExpr, executeType, kind, fields, hasInput, complex, title, varName, apiPath,
//   hookName, actionName, formName, containerSpec, typeSpec, publicSpec }

const cx = (styling, classes) => (styling === 'tailwind' ? ` className="${classes}"` : '');
const unique = (arr) => [...new Set(arr)];

/** Agrupa imports por módulo: [{spec, names}] -> líneas `import { a, b } from 'spec';` */
function importLines(entries, typeOnly = false) {
  const bySpec = new Map();
  for (const { spec, name } of entries) bySpec.set(spec, unique([...(bySpec.get(spec) ?? []), name]));
  return [...bySpec].map(([spec, names]) => `import ${typeOnly ? 'type ' : ''}{ ${names.join(', ')} } from '${spec}';`);
}

// ---------- Validación (zod o manual) ----------

/**
 * Mensajes de error en español. zod 3 usa required_error / invalid_type_error;
 * zod 4 los quitó y usa una sola función `error`.
 */
function zodMessages(f, typeLabel, zodMajor) {
  const required = `'${f.name} es obligatorio'`;
  const invalid = `'${f.name} debe ser ${typeLabel}'`;
  return zodMajor >= 4
    ? `{ error: (issue) => (issue.input === undefined ? ${required} : ${invalid}) }`
    : `{ required_error: ${required}, invalid_type_error: ${invalid} }`;
}

/** source: 'form' (FormData), 'search' (searchParams) o 'json' (body JSON) */
function zodField(f, source, zodMajor = 3) {
  const num = zodMessages(f, 'un número', zodMajor);
  const str = zodMessages(f, 'texto', zodMajor);
  if (source === 'json') {
    const base =
      f.type === 'number' ? `z.number(${num})`
      : f.type === 'boolean' ? `z.boolean(${zodMessages(f, 'verdadero o falso', zodMajor)})`
      : `z.string(${str})${f.optional ? '' : `.min(1, '${f.name} es obligatorio')`}`;
    return f.optional ? `${base}.optional()` : base;
  }
  if (f.type === 'boolean') return `z.preprocess((value) => value === 'on' || value === 'true', z.boolean())`;
  if (f.type === 'number') {
    return `z.preprocess((value) => (value === '' || value == null ? undefined : Number(value)), z.number(${num})${f.optional ? '.optional()' : ''})`;
  }
  return f.optional
    ? `z.preprocess((value) => (value === '' ? undefined : value), z.string().optional())`
    : `z.string(${str}).min(1, '${f.name} es obligatorio')`;
}

export function zodSchema(name, fields, source, zodMajor = 3) {
  return `const ${name} = z.object({
${fields.map((f) => `  ${f.name}: ${zodField(f, source, zodMajor)},`).join('\n')}
});`;
}

/** Parser manual (sin dependencias). Devuelve { ok, data } | { ok: false, message }. */
export function manualParser(name, fields, source) {
  const get = (f) => (source === 'json' ? `raw.${f.name}` : `raw.get('${f.name}')`);
  const rawType = source === 'json' ? 'Record<string, unknown>' : source === 'search' ? 'URLSearchParams' : 'FormData';
  const lines = fields.map((f) => {
    if (f.type === 'boolean') {
      return source === 'json' ? `  const ${f.name} = ${get(f)} === true;` : `  const ${f.name} = ${get(f)} === 'on' || ${get(f)} === 'true';`;
    }
    if (f.type === 'number') {
      return `  const ${f.name}Raw = ${get(f)};
  const ${f.name} = ${f.name}Raw === null || ${f.name}Raw === undefined || ${f.name}Raw === '' ? undefined : Number(${f.name}Raw);
  if (${f.optional ? `${f.name} !== undefined && ` : ''}(${f.name} === undefined || Number.isNaN(${f.name}))) errors.push('${f.name} debe ser un número');`;
    }
    return `  const ${f.name}Raw = ${get(f)};
  const ${f.name} = typeof ${f.name}Raw === 'string' && ${f.name}Raw.trim() !== '' ? ${f.name}Raw.trim() : undefined;${f.optional ? '' : `\n  if (${f.name} === undefined) errors.push('${f.name} es obligatorio');`}`;
  });
  const data = fields.map((f) => (f.optional || f.type === 'boolean' ? f.name : `${f.name}: ${f.name} as ${f.type}`)).join(', ');
  return `function ${name}(raw: ${rawType}) {
  const errors: string[] = [];
${lines.join('\n')}
  if (errors.length) return { ok: false as const, message: errors.join(', ') };
  return { ok: true as const, data: { ${data} } };
}`;
}

const validatorName = (b) => (b.validation === 'zod' ? `${b.varName}Schema` : `parse${b.baseName}Input`);

function validatorDecl(b, source) {
  if (!b.hasInput) return '';
  return b.validation === 'zod' ? zodSchema(validatorName(b), b.fields, source, b.zodMajor) : manualParser(validatorName(b), b.fields, source);
}

/** Devuelve [código que valida `rawExpr` y declara `input`, en caso de error ejecuta `onError(msgExpr)`] */
function validateBlock(b, rawExpr, onError, indent = '  ') {
  if (!b.hasInput) return '';
  const cast = b.complex ? ` as unknown as Parameters<${b.executeType}>[0]` : '';
  const code =
    b.validation === 'zod'
      ? `const parsed = ${validatorName(b)}.safeParse(${rawExpr});
if (!parsed.success) {
  ${onError("parsed.error.issues.map((issue) => issue.message).join(', ')")}
}
const input = parsed.data${cast};`
      : `const parsed = ${validatorName(b)}(${rawExpr});
if (!parsed.ok) {
  ${onError('parsed.message')}
}
const input = parsed.data${cast};`;
  return code.split('\n').map((l) => indent + l).join('\n') + '\n';
}

// ---------- Campos de formulario ----------

function formField(f, styling) {
  const label = f.name;
  if (f.type === 'boolean') {
    return `      <label${cx(styling, 'flex items-center gap-2')}>
        <input name="${f.name}" type="checkbox" />
        ${label}
      </label>`;
  }
  const type = f.type === 'number' ? 'number' : 'text';
  return `      <label${cx(styling, 'flex flex-col gap-1')}>
        <span>${label}${f.optional ? ' (opcional)' : ''}</span>
        <input name="${f.name}" type="${type}"${f.optional ? '' : ' required'}${cx(styling, 'rounded border px-3 py-2')} />
      </label>`;
}

/** Expresión que construye el input del caso de uso a partir de searchParams ya resueltos (objeto). */
function inputFromSearchObject(b, objName) {
  const parts = b.fields.map((f) => {
    const v = `${objName}.${f.name}`;
    const str = `(typeof ${v} === 'string' ? ${v} : undefined)`;
    if (f.type === 'boolean') return `${f.name}: ${v} === 'true'`;
    if (f.type === 'number') return `${f.name}: ${f.optional ? `${str} ? Number(${v}) : undefined` : `Number(${v} ?? 0)`}`;
    return `${f.name}: ${f.optional ? str : `${str} ?? ''`}`;
  });
  const cast = b.complex ? ` as unknown as Parameters<${b.executeType}>[0]` : '';
  return `{ ${parts.join(', ')} }${cast}`;
}

function dataSection(b, valueExpr, styling) {
  return `      <section${cx(styling, 'rounded border p-4')}>
        <h2${cx(styling, 'mb-2 font-semibold')}>${b.title}</h2>
        ${valueExpr}
      </section>`;
}

// =====================================================================
// SERVER ACTIONS
// =====================================================================

export function actionStateFile() {
  return `export type ActionState = {
  status: 'idle' | 'success' | 'error';
  message?: string;
};

export const initialActionState: ActionState = { status: 'idle' };
`;
}

export function actionsFile(commands, { route }) {
  const imports = [
    `import { revalidatePath } from 'next/cache';`,
    ...(commands.some((b) => b.hasInput && b.validation === 'zod') ? [`import { z } from 'zod';`] : []),
    ...importLines(commands.map((b) => ({ spec: b.containerSpec, name: b.importName }))),
    `import type { ActionState } from './action-state';`,
  ];
  const blocks = commands.map((b) => {
    const decl = validatorDecl(b, 'form');
    const onError = (msg) => `return { status: 'error', message: ${msg} };`;
    const source = b.validation === 'zod' ? 'Object.fromEntries(formData)' : 'formData';
    return `${decl ? decl + '\n\n' : ''}export async function ${b.actionName}(_previous: ActionState, ${b.hasInput ? 'formData' : '_formData'}: FormData): Promise<ActionState> {
${validateBlock(b, source, onError)}  try {
    await ${b.useCaseExpr}.execute(${b.hasInput ? 'input' : ''});
    revalidatePath('${route}');
    return { status: 'success', message: 'Listo' };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : 'Error inesperado' };
  }
}`;
  });
  return `'use server';

${imports.join('\n')}

${blocks.join('\n\n')}
`;
}

export function actionFormFile(b, { styling }) {
  return `'use client';

import { useActionState } from 'react';
import { ${b.actionName} } from './actions';
import { initialActionState } from './action-state';

export function ${b.formName}() {
  const [state, formAction, isPending] = useActionState(${b.actionName}, initialActionState);

  return (
    <form action={formAction}${cx(styling, 'flex flex-col gap-3 rounded border p-4')}>
      <h2${cx(styling, 'font-semibold')}>${b.title}</h2>
${b.fields.map((f) => formField(f, styling)).join('\n')}
      <button type="submit" disabled={isPending}${cx(styling, 'self-start rounded bg-black px-4 py-2 text-white disabled:opacity-50')}>
        {isPending ? 'Procesando…' : '${b.title}'}
      </button>
      {state.message && (
        <output${cx(styling, "block text-sm")} data-status={state.status}>
          {state.message}
        </output>
      )}
    </form>
  );
}
`;
}

export function serverScreenFile(screen, queries, commands, { styling }) {
  const needsSearch = queries.some((b) => b.hasInput);
  const imports = [
    ...importLines(queries.map((b) => ({ spec: b.containerSpec, name: b.importName }))),
    ...commands.map((b) => `import { ${b.formName} } from './${b.formFile}';`),
  ];
  const calls = queries.map((b) => `${b.useCaseExpr}.execute(${b.hasInput ? inputFromSearchObject(b, 'query') : ''})`);
  const load =
    queries.length === 0
      ? ''
      : queries.length === 1
        ? `  const ${queries[0].varName} = await ${calls[0]};\n\n`
        : `  const [${queries.map((b) => b.varName).join(', ')}] = await Promise.all([\n${calls.map((c) => `    ${c},`).join('\n')}\n  ]);\n\n`;
  return `${imports.join('\n')}${imports.length ? '\n\n' : ''}type ${screen.pascal}ScreenProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

/** Pantalla "${screen.name}" (Server Component): carga datos con casos de uso y delega mutaciones a Server Actions. */
export async function ${screen.pascal}Screen(${needsSearch ? '{ searchParams }' : '_props'}: ${screen.pascal}ScreenProps) {
${needsSearch ? '  const query = (await searchParams) ?? {};\n' : ''}${load}  return (
    <main${cx(styling, 'mx-auto flex max-w-3xl flex-col gap-6 p-6')}>
      <h1${cx(styling, 'text-2xl font-bold')}>${screen.name}</h1>
${queries.map((b) => dataSection(b, `<pre${cx(styling, 'overflow-auto text-sm')}>{JSON.stringify(${b.varName}, null, 2)}</pre>`, styling)).join('\n')}
${commands.map((b) => `      <${b.formName} />`).join('\n')}
    </main>
  );
}
`.replace(/\n\n\n+/g, '\n\n');
}

// =====================================================================
// REACT QUERY
// =====================================================================

export function routeHandlerFile(b) {
  const isQuery = b.kind === 'query';
  const verb = isQuery ? 'GET' : 'POST';
  const zod = b.hasInput && b.validation === 'zod';
  const source = isQuery ? 'search' : 'json';
  const raw = isQuery
    ? b.validation === 'zod' ? 'Object.fromEntries(request.nextUrl.searchParams)' : 'request.nextUrl.searchParams'
    : 'body';
  const onError = (msg) => `return NextResponse.json({ message: ${msg} }, { status: 400 });`;
  return `import { NextResponse, type NextRequest } from 'next/server';
${zod ? `import { z } from 'zod';\n` : ''}import { ${b.importName} } from '${b.publicSpec}';

${validatorDecl(b, source)}${b.hasInput ? '\n\n' : ''}export async function ${verb}(${b.hasInput ? 'request' : '_request'}: NextRequest) {
${!isQuery && b.hasInput ? '  const body = await request.json().catch(() => ({}));\n' : ''}${validateBlock(b, raw, onError)}  try {
    const result = await ${b.useCaseExpr}.execute(${b.hasInput ? 'input' : ''});
    return NextResponse.json(result ?? null);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error inesperado';
    return NextResponse.json({ message }, { status: 500 });
  }
}
`;
}

export function hooksFile(screen, bindings) {
  const types = importLines(bindings.map((b) => ({ spec: b.typeSpec, name: b.className })), true);
  const hooks = bindings.map((b) => {
    if (b.kind === 'query') {
      const arg = b.hasInput ? `input: Input<${b.className}>` : '';
      const url = b.hasInput ? `\`${b.apiPath}?\${toSearch(input)}\`` : `'${b.apiPath}'`;
      return `export function ${b.hookName}(${arg}) {
  return useQuery({
    queryKey: ['${b.feature}', '${b.key}'${b.hasInput ? ', input' : ''}],
    queryFn: () => request<Output<${b.className}>>(${url}),
  });
}`;
    }
    return `export function ${b.hookName}() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (${b.hasInput ? `input: Input<${b.className}>` : ''}) =>
      request<Output<${b.className}>>('${b.apiPath}', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(${b.hasInput ? 'input' : '{}'}),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['${b.feature}'] }),
  });
}`;
  });
  const usesQuery = bindings.some((b) => b.kind === 'query');
  const usesMutation = bindings.some((b) => b.kind === 'command');
  const needsSearch = bindings.some((b) => b.kind === 'query' && b.hasInput);
  const rq = [usesMutation && 'useMutation', usesQuery && 'useQuery', usesMutation && 'useQueryClient'].filter(Boolean);
  return `'use client';

import { ${rq.join(', ')} } from '@tanstack/react-query';
${types.join('\n')}

type Input<T> = T extends { execute(input: infer I): unknown } ? I : never;
type Output<T> = T extends { execute(...args: never[]): infer R } ? Awaited<R> : never;

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.message ?? \`Error \${response.status}\`);
  return body as T;
}
${needsSearch ? `
function toSearch(input: object): string {
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, String(value)]);
  return new URLSearchParams(entries).toString();
}
` : ''}
${hooks.join('\n\n')}
`;
}

function inputFromForm(b) {
  const parts = b.fields.map((f) => {
    const v = `formData.get('${f.name}')`;
    if (f.type === 'boolean') return `${f.name}: ${v} === 'on'`;
    if (f.type === 'number') return `${f.name}: ${f.optional ? `${v} ? Number(${v}) : undefined` : `Number(${v})`}`;
    return `${f.name}: ${f.optional ? `(${v} as string | null) || undefined` : `String(${v} ?? '')`}`;
  });
  const cast = b.complex ? ` as unknown as Parameters<ReturnType<typeof ${b.hookName}>['mutate']>[0]` : '';
  return `{ ${parts.join(', ')} }${cast}`;
}

export function mutationFormFile(b, { styling }) {
  return `'use client';

import type { FormEvent } from 'react';
import { ${b.hookName} } from './hooks';

export function ${b.formName}() {
  const mutation = ${b.hookName}();

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
${b.hasInput ? `    const formData = new FormData(event.currentTarget);\n    mutation.mutate(${inputFromForm(b)});` : '    mutation.mutate();'}
  }

  return (
    <form onSubmit={handleSubmit}${cx(styling, 'flex flex-col gap-3 rounded border p-4')}>
      <h2${cx(styling, 'font-semibold')}>${b.title}</h2>
${b.fields.map((f) => formField(f, styling)).join('\n')}
      <button type="submit" disabled={mutation.isPending}${cx(styling, 'self-start rounded bg-black px-4 py-2 text-white disabled:opacity-50')}>
        {mutation.isPending ? 'Procesando…' : '${b.title}'}
      </button>
      {mutation.isError && <p role="alert">{mutation.error.message}</p>}
      {mutation.isSuccess && <output>Listo</output>}
    </form>
  );
}
`;
}

export function clientScreenFile(screen, queries, commands, { styling }) {
  const needsSearch = queries.some((b) => b.hasInput);
  const hookNames = queries.map((b) => b.hookName);
  const imports = [
    ...(hookNames.length ? [`import { ${hookNames.join(', ')} } from './hooks';`] : []),
    ...commands.map((b) => `import { ${b.formName} } from './${b.formFile}';`),
  ];
  const typeImports = needsSearch ? '' : '';
  const render = (b) =>
    `{${b.varName}.isPending ? (
          <p>Cargando…</p>
        ) : ${b.varName}.isError ? (
          <p role="alert">{${b.varName}.error.message}</p>
        ) : (
          <pre${cx(styling, 'overflow-auto text-sm')}>{JSON.stringify(${b.varName}.data, null, 2)}</pre>
        )}`;
  return `'use client';

${imports.join('\n')}${typeImports}

type ${screen.pascal}ScreenProps = {
  searchParams?: Record<string, string | string[] | undefined>;
};

/** Pantalla "${screen.name}" (Client Component): datos con useQuery y mutaciones con useMutation. */
export function ${screen.pascal}Screen(${needsSearch ? '{ searchParams = {} }' : '_props'}: ${screen.pascal}ScreenProps) {
${needsSearch ? '  const query = searchParams;\n' : ''}${queries.map((b) => `  const ${b.varName} = ${b.hookName}(${b.hasInput ? inputFromSearchObject({ ...b, complex: false }, 'query') : ''});`).join('\n')}

  return (
    <main${cx(styling, 'mx-auto flex max-w-3xl flex-col gap-6 p-6')}>
      <h1${cx(styling, 'text-2xl font-bold')}>${screen.name}</h1>
${queries.map((b) => dataSection(b, render(b), styling)).join('\n')}
${commands.map((b) => `      <${b.formName} />`).join('\n')}
    </main>
  );
}
`.replace(/\n\n\n+/g, '\n\n');
}

export function queryProviderFile() {
  return `'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

export function QueryProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } }));
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
`;
}

// =====================================================================
// RUTA (app/)
// =====================================================================

export function pageFile(screen, { screenSpec, dataLayer, hasQueries, providerSpec }) {
  const wrap = (inner) => (providerSpec ? `<QueryProvider>${inner}</QueryProvider>` : inner);
  const screenProps = dataLayer === 'server-actions' ? 'searchParams={searchParams}' : 'searchParams={await searchParams}';
  return `${providerSpec ? `import { QueryProvider } from '${providerSpec}';\n` : ''}import { ${screen.pascal}Screen } from '${screenSpec}';
${dataLayer === 'server-actions' && hasQueries ? `
// La pantalla consulta datos en cada request (evita que el build intente prerenderizarla).
export const dynamic = 'force-dynamic';
` : ''}
type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default ${dataLayer === 'server-actions' ? '' : 'async '}function ${screen.pascal}Page({ searchParams }: PageProps) {
  return ${wrap(`<${screen.pascal}Screen ${screenProps} />`)};
}
`;
}

export function loadingFile() {
  return `export default function Loading() {
  return <p>Cargando…</p>;
}
`;
}

export function errorFile() {
  return `'use client';

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert">
      <p>Ocurrió un error: {error.message}</p>
      <button type="button" onClick={() => reset()}>
        Reintentar
      </button>
    </div>
  );
}
`;
}
