import fs from 'node:fs';
import path from 'node:path';
import { Node, VariableDeclarationKind } from 'ts-morph';
import { camel, kebab, pascal, verbOf, words } from './naming.mjs';
import { readJson } from './config.mjs';
import { toPosix } from './scanner.mjs';
import * as core from './templates/core.mjs';
import * as ui from './templates/presentation.mjs';

/**
 * Aplica un plan normalizado sobre el proyecto ts-morph (en memoria).
 * No escribe en disco: devuelve qué archivos se crean/modifican para poder confirmar o hacer dry-run.
 */
export function generate({ project, scan, plan, config, cwd }) {
  const errors = [...plan.errors];
  const warnings = [...plan.warnings];
  const notes = [];
  const skipped = [];
  const { layout, paths } = config;
  const { choices } = plan;
  const existedBefore = new Set(project.getSourceFiles().map((sf) => sf.getFilePath()));

  // ---------- helpers de rutas ----------
  const featureDir = (f) => path.join(cwd, paths.featuresDir, f);
  const inFeature = (f, ...parts) => path.join(featureDir(f), ...parts);
  const stripExt = (p) => p.replace(/\.(tsx?|jsx?)$/, '');
  const spec = (fromFile, toFile) => {
    let rel = toPosix(path.relative(path.dirname(fromFile), stripExt(toFile)));
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return rel.replace(/\/index$/, '');
  };
  const publicApiPath = (f) => inFeature(f, layout.publicApi);
  const publicSpec = (fromFile, f) => (paths.featuresAlias ? `${paths.featuresAlias}/${f}` : spec(fromFile, publicApiPath(f)));

  const getOrCreate = (file, text) => {
    const existing = project.getSourceFile(file) ?? (fs.existsSync(file) ? project.addSourceFileAtPath(file) : null);
    if (existing) return { sf: existing, created: false };
    return { sf: project.createSourceFile(file, text), created: true };
  };
  /** Crea un archivo nuevo; si ya existe no lo toca (nunca sobrescribe). */
  const createOnly = (file, text) => {
    const { sf, created } = getOrCreate(file, text);
    if (!created) skipped.push(file);
    return sf;
  };

  function ensureImport(sf, moduleSpecifier, name, typeOnly = false) {
    if (declaresLocally(sf, name)) return;
    const decls = sf.getImportDeclarations().filter((d) => d.getModuleSpecifierValue() === moduleSpecifier);
    if (decls.some((d) => d.getNamedImports().some((n) => n.getName() === name))) return;
    const target = decls.find((d) => d.isTypeOnly() === typeOnly);
    if (target) target.addNamedImport(name);
    else sf.addImportDeclaration({ moduleSpecifier, namedImports: [name], isTypeOnly: typeOnly });
  }
  const declaresLocally = (sf, name) =>
    Boolean(sf.getInterface(name) || sf.getTypeAlias(name) || sf.getClass(name) || sf.getVariableDeclaration(name));

  const classesImplementing = (iface) =>
    project
      .getSourceFiles()
      .flatMap((sf) => sf.getClasses())
      .filter((c) => c.getImplements().some((i) => i.getExpression().getText() === iface));

  // ---------- casos de uso nuevos: entidad, puerto, adaptadores, caso de uso, prueba ----------
  const paths_ = (uc) => ({
    entity: inFeature(uc.feature, layout.entities, `${uc.entity.name}.ts`),
    repository: inFeature(uc.feature, layout.repositories, `${uc.repository.name}.ts`),
    useCase: inFeature(uc.feature, layout.useCases, `${uc.className}.ts`),
    test: inFeature(uc.feature, layout.useCases, `${uc.className}.test.ts`),
    http: inFeature(uc.feature, layout.adapters, `${uc.adapters.http}.ts`),
    inMemory: inFeature(uc.feature, layout.adapters, `${uc.adapters.inMemory}.ts`),
  });
  const featureScan = scan.feature(plan.feature);
  const existingFile = (list, name) => list?.find((x) => x.name === name)?.file;

  for (const uc of plan.create) {
    const p = paths_(uc);
    p.entity = existingFile(featureScan?.entities, uc.entity.name) ?? p.entity;
    p.repository = existingFile(featureScan?.repositories, uc.repository.name) ?? p.repository;
    uc.files = p;

    // Entidad
    if (uc.entity.isNew) createOnly(p.entity, core.entityFile(uc.entity));

    // Puerto: archivo + tipo de parámetros + método
    const { sf: portSf } = getOrCreate(p.repository, core.portFile(uc, { entity: spec(p.repository, p.entity) }));
    if (uc.output !== 'void') ensureImport(portSf, spec(p.repository, p.entity), uc.entity.name, true);
    const iface = portSf.getInterface(uc.repository.name);
    if (!iface) {
      errors.push(`${p.repository} no declara la interfaz ${uc.repository.name}.`);
      continue;
    }
    if (uc.paramsType && !portSf.getTypeAlias(uc.paramsType)) {
      portSf.insertStatements(iface.getChildIndex(), `export type ${uc.paramsType} = ${core.paramsTypeText(uc)};\n`);
    }
    if (iface.getMethod(uc.method)) {
      warnings.push(`${uc.repository.name}.${uc.method} ya existía; se usa sin cambios.`);
    } else {
      iface.addMethod({
        name: uc.method,
        parameters: uc.paramsType ? [{ name: 'params', type: uc.paramsType }] : [],
        returnType: `Promise<${core.outputType(uc)}>`,
      });
    }

    // Adaptadores nuevos (solo si el repositorio es nuevo)
    if (uc.repository.isNew) {
      const imports = (file) => ({ repository: spec(file, p.repository), entity: spec(file, p.entity) });
      if (choices.adapter === 'http') createOnly(p.http, core.httpAdapterFile(uc, imports(p.http)));
      if (choices.adapter === 'in-memory' || choices.inMemoryAdapter) createOnly(p.inMemory, core.inMemoryAdapterFile(uc, imports(p.inMemory)));
    }

    // Agrega el método a TODAS las clases que implementan el puerto (nuevas o existentes)
    const implementations = classesImplementing(uc.repository.name);
    if (implementations.length === 0) warnings.push(`Nadie implementa ${uc.repository.name}; crea un adaptador en infrastructure.`);
    for (const cls of implementations) {
      if (cls.getMethod(uc.method)) continue;
      const sf = cls.getSourceFile();
      const isMemory = /^InMemory/.test(cls.getName()) || Boolean(cls.getMethod('matches'));
      const hasHelpers = isMemory ? Boolean(cls.getMethod('matches')) : Boolean(cls.getMethod('request') && cls.getMethod('query'));
      const body = isMemory ? core.inMemoryMethodBody(uc, hasHelpers) : core.httpMethodBody(uc, hasHelpers);
      cls.addMethod({
        name: uc.method,
        isAsync: true,
        parameters: uc.paramsType ? [{ name: 'params', type: uc.paramsType }] : [],
        returnType: `Promise<${core.outputType(uc)}>`,
        statements: body,
      });
      if (uc.paramsType) ensureImport(sf, spec(sf.getFilePath(), p.repository), uc.paramsType, true);
      if (uc.output !== 'void' || isMemory) ensureImport(sf, spec(sf.getFilePath(), p.entity), uc.entity.name, true);
      if (!hasHelpers) notes.push(`Completa ${cls.getName()}.${uc.method} (quedó con un TODO).`);
    }

    // Caso de uso + prueba
    createOnly(p.useCase, core.useCaseFile(uc, { repository: spec(p.useCase, p.repository), entity: spec(p.useCase, p.entity) }));
    if (choices.tests !== 'none') createOnly(p.test, core.useCaseTestFile(uc, { repository: spec(p.test, p.repository) }, choices.tests));
  }

  // ---------- container (composition root) ----------
  function container(feature) {
    const file = inFeature(feature, layout.container);
    const varName = scan.feature(feature)?.container.varName ?? `${camel(feature)}Container`;
    const { sf } = getOrCreate(file, core.containerFile(varName, feature));
    const decl = sf.getVariableDeclarations().find((d) => Node.isObjectLiteralExpression(d.getInitializer())) ?? null;
    if (!decl) throw new Error(`${file} no tiene un objeto container exportado.`);
    return { sf, file, varName: decl.getName(), object: decl.getInitializer(), statement: decl.getVariableStatement() };
  }

  /** Conecta un caso de uso en el container de su feature. Devuelve el nombre de la propiedad. */
  function wire(feature, className, useCaseFile, deps) {
    const c = container(feature);
    for (const prop of c.object.getProperties()) {
      const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : null;
      if (init && Node.isNewExpression(init) && init.getExpression().getText() === className) return { prop: prop.getName(), container: c };
    }
    const args = [];
    for (const dep of deps) {
      // 1) ¿ya hay una instancia en el container cuyo tipo implementa el puerto?
      const existingVar = c.sf.getVariableDeclarations().find((d) => {
        const init = d.getInitializer();
        if (!init || !Node.isNewExpression(init)) return false;
        const cls = project.getSourceFiles().flatMap((s) => s.getClasses()).find((k) => k.getName() === init.getExpression().getText());
        return cls?.getImplements().some((i) => i.getExpression().getText() === dep.type);
      });
      if (existingVar) {
        args.push(existingVar.getName());
        continue;
      }
      // 2) Busca un adaptador que implemente el puerto (prefiere el de la opción "adapter")
      const candidates = classesImplementing(dep.type);
      const preferred = choices.adapter === 'in-memory' ? /^InMemory/ : /^(?!InMemory)/;
      const adapter = candidates.find((k) => preferred.test(k.getName())) ?? candidates[0];
      if (!adapter) {
        errors.push(`No hay ningún adaptador que implemente ${dep.type} (dependencia de ${className}).`);
        return { prop: null, container: c };
      }
      let varName = camel(dep.type);
      while (c.sf.getVariableDeclaration(varName)) varName += '2';
      c.sf.insertVariableStatement(c.statement.getChildIndex(), {
        declarationKind: VariableDeclarationKind.Const,
        declarations: [{ name: varName, initializer: `new ${adapter.getName()}()` }],
      });
      ensureImport(c.sf, spec(c.file, adapter.getSourceFile().getFilePath()), adapter.getName());
      args.push(varName);
    }
    let prop = camel(className.replace(new RegExp(`${config.useCaseSuffix}$`), ''));
    while (c.object.getProperty(prop)) prop += '2';
    c.object.addPropertyAssignment({ name: prop, initializer: `new ${className}(${args.join(', ')})` });
    ensureImport(c.sf, spec(c.file, useCaseFile), className);
    notes.push(`${className} conectado en ${feature}/${layout.container} como "${prop}".`);
    return { prop, container: c };
  }

  /** Asegura que el feature exponga su container y los tipos indicados en su API pública. */
  function exposePublicApi(feature, typeExports) {
    const file = publicApiPath(feature);
    const { sf } = getOrCreate(file, core.publicApiFile(feature));
    const c = container(feature);
    const ensureExport = (moduleSpecifier, name, isTypeOnly) => {
      const decls = sf.getExportDeclarations().filter((d) => d.getModuleSpecifierValue() === moduleSpecifier);
      if (decls.some((d) => d.getNamedExports().some((n) => n.getName() === name))) return;
      const target = decls.find((d) => d.isTypeOnly() === isTypeOnly);
      if (target) target.addNamedExport(name);
      else sf.addExportDeclaration({ moduleSpecifier, namedExports: [name], isTypeOnly });
    };
    ensureExport(spec(file, c.file), c.varName, false);
    for (const { name, file: target } of typeExports) ensureExport(spec(file, target), name, true);
  }

  // ---------- conectar todo lo que usará la pantalla ----------
  const used = [];
  for (const uc of plan.create) {
    if (!uc.files) continue;
    const { prop, container: c } = wire(uc.feature, uc.className, uc.files.useCase, [{ type: uc.repository.name }]);
    used.push({ uc, prop, containerVar: c.varName, file: uc.files.useCase, fields: uc.input, complex: false, hasInput: Boolean(uc.paramsType) });
  }
  for (const uc of plan.reuse) {
    const { prop, container: c } = wire(uc.feature, uc.className, uc.file, uc.deps);
    if (!prop) continue;
    const fields = uc.input?.fields ?? [];
    if (uc.input && fields.length === 0) warnings.push(`${uc.className}.execute recibe "${uc.input.typeText}" (no es un objeto): revisa el input generado.`);
    used.push({
      uc,
      prop,
      containerVar: c.varName,
      file: uc.file,
      fields: fields.map(({ complex, ...f }) => f),
      complex: Boolean(uc.input) && (fields.length === 0 || fields.some((f) => f.complex)),
      hasInput: Boolean(uc.input),
    });
  }

  const byFeature = new Map();
  for (const u of used) {
    const list = byFeature.get(u.uc.feature) ?? [];
    list.push({ name: u.uc.className, file: u.file });
    if (u.uc.isNew && u.uc.output !== 'void') list.push({ name: u.uc.entity.name, file: u.uc.files.entity });
    byFeature.set(u.uc.feature, list);
  }
  for (const [feature, types] of byFeature) exposePublicApi(feature, types);

  // ---------- pantalla ----------
  if (plan.screen && errors.length === 0) {
    const screen = plan.screen;
    const screenDir = inFeature(plan.feature, layout.screens, screen.kebab);
    const at = (name) => path.join(screenDir, name);
    const probe = at('x.tsx');
    const urlPath = screen.route.split('/').filter((s) => !/^\(.*\)$/.test(s)).join('/') || '/';

    const names = new Set();
    const uniqueName = (n) => {
      let candidate = n;
      for (let i = 2; names.has(candidate); i++) candidate = `${n}${i}`;
      names.add(candidate);
      return candidate;
    };
    const bindings = used.map((u) => {
      const base = u.uc.isNew ? u.uc.baseName : u.uc.baseName;
      const kind = u.uc.kind;
      const verb = verbOf(base);
      const noun = base.slice(verb.length) || base;
      const ownFeature = u.uc.feature === plan.feature;
      return {
        feature: u.uc.feature,
        className: u.uc.className,
        baseName: base,
        prop: u.prop,
        kind,
        fields: u.fields,
        hasInput: u.hasInput,
        complex: u.complex,
        containerVar: u.containerVar,
        validation: choices.validation,
        title: sentence(base),
        varName: uniqueName(kind === 'query' ? camel(noun) : camel(base)),
        apiPath: `/api/${kebab(u.uc.feature)}/${kebab(base)}`,
        hookName: `use${pascal(base)}`,
        actionName: `${camel(base)}Action`,
        formName: `${pascal(base)}Form`,
        containerSpec: ownFeature ? spec(probe, inFeature(plan.feature, layout.container)) : publicSpec(probe, u.uc.feature),
        typeSpec: ownFeature ? spec(probe, u.file) : publicSpec(probe, u.uc.feature),
      };
    });
    const queries = bindings.filter((b) => b.kind === 'query');
    const commands = bindings.filter((b) => b.kind === 'command');
    const opts = { styling: choices.styling, route: urlPath };

    const screenFile = at(`${screen.pascal}Screen.tsx`);
    if (choices.dataLayer === 'react-query') {
      createOnly(at('hooks.ts'), ui.hooksFile(screen, bindings));
      for (const b of commands) createOnly(at(`${b.formName}.tsx`), ui.mutationFormFile(b, opts));
      createOnly(screenFile, ui.clientScreenFile(screen, queries, commands, opts));
      for (const b of bindings) {
        const routeFile = path.join(cwd, paths.appDir, 'api', kebab(b.feature), kebab(b.baseName), 'route.ts');
        createOnly(routeFile, ui.routeHandlerFile({ ...b, publicSpec: publicSpec(routeFile, b.feature) }));
      }
    } else {
      if (commands.length) {
        createOnly(at('action-state.ts'), ui.actionStateFile());
        createOnly(at('actions.ts'), ui.actionsFile(commands, opts));
        for (const b of commands) createOnly(at(`${b.formName}.tsx`), ui.actionFormFile(b, opts));
      }
      createOnly(screenFile, ui.serverScreenFile(screen, queries, commands, opts));
    }

    // Ruta en app/
    const routeDir = path.join(cwd, paths.appDir, ...screen.route.split('/').filter(Boolean));
    const pagePath = path.join(routeDir, 'page.tsx');
    let providerSpec = null;
    if (choices.dataLayer === 'react-query' && !projectHasQueryProvider(cwd, paths)) {
      const providerFile = path.join(cwd, paths.sharedDir, 'presentation', 'providers', 'QueryProvider.tsx');
      createOnly(providerFile, ui.queryProviderFile());
      providerSpec = paths.sharedAlias ? `${paths.sharedAlias}/presentation/providers/QueryProvider` : spec(pagePath, providerFile);
      notes.push('Se envolvió la página con QueryProvider. Si prefieres, muévelo a tu layout raíz y quítalo de la página.');
    }
    const screenSpec = paths.featuresAlias
      ? `${paths.featuresAlias}/${plan.feature}/${layout.screens}/${screen.kebab}/${screen.pascal}Screen`
      : spec(pagePath, screenFile);
    createOnly(pagePath, ui.pageFile(screen, { screenSpec, dataLayer: choices.dataLayer, hasQueries: queries.length > 0, providerSpec }));
    createOnly(path.join(routeDir, 'loading.tsx'), ui.loadingFile());
    createOnly(path.join(routeDir, 'error.tsx'), ui.errorFile());
    notes.push(`Ruta: ${urlPath}`);
  }

  // ---------- dependencias que faltan ----------
  const pkg = readJson(path.join(cwd, 'package.json')) ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const missing = [];
  if (choices.validation === 'zod' && !deps.zod) missing.push('zod');
  if (plan.screen && choices.dataLayer === 'react-query' && !deps['@tanstack/react-query']) missing.push('@tanstack/react-query');
  if (plan.create.length && choices.tests !== 'none' && !deps[choices.tests]) missing.push(choices.tests === 'jest' ? '-D jest @types/jest' : '-D vitest');
  if (missing.length) notes.push(`Faltan dependencias: npm i ${missing.join(' ')}`);

  // ---------- resumen ----------
  const changes = project
    .getSourceFiles()
    .filter((sf) => !sf.isSaved())
    .map((sf) => ({ file: sf.getFilePath(), action: existedBefore.has(sf.getFilePath()) || fs.existsSync(sf.getFilePath()) ? 'update' : 'create' }))
    .sort((a, b) => a.file.localeCompare(b.file));

  return { changes, skipped: [...new Set(skipped)], errors, warnings, notes };
}

const sentence = (name) => {
  const w = words(name);
  return w.length ? w[0].charAt(0).toUpperCase() + w[0].slice(1) + (w.length > 1 ? ' ' + w.slice(1).join(' ') : '') : name;
};

function projectHasQueryProvider(cwd, paths) {
  const roots = [paths.appDir, paths.sharedDir].map((d) => path.join(cwd, d));
  const stack = roots.filter((r) => fs.existsSync(r));
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'api') stack.push(full);
      } else if (/layout\.(t|j)sx?$/.test(entry.name) && fs.readFileSync(full, 'utf8').includes('QueryClientProvider')) {
        return true;
      } else if (/layout\.(t|j)sx?$/.test(entry.name) && fs.readFileSync(full, 'utf8').includes('QueryProvider')) {
        return true;
      }
    }
  }
  return false;
}
