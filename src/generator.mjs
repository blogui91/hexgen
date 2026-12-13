import fs from 'node:fs';
import path from 'node:path';
import { Node, SyntaxKind, VariableDeclarationKind } from 'ts-morph';
import { camel, fileBase, kebab, pascal, verbOf, words } from './naming.mjs';
import { publicApiFiles, readJson } from './config.mjs';
import { createdClass, toPosix } from './scanner.mjs';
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
  const fb = (kind, name) => fileBase(kind, name, config.naming, { useCaseSuffix: config.useCaseSuffix });
  const adaptersDir = (tech) => layout.adapters.replace('{tech}', tech);
  const { choices } = plan;
  const pkg = readJson(path.join(cwd, 'package.json')) ?? {};
  const pkgDeps = { ...pkg.dependencies, ...pkg.devDependencies };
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
  // Archivo donde hexgen expone lo nuevo: server.ts si está en la lista (Next separa cliente y servidor), si no el primero.
  const writeApi = publicApiFiles(layout).find((f) => /^server\./.test(f)) ?? publicApiFiles(layout)[0];
  const publicApiPath = (f) => inFeature(f, writeApi);
  const apiSuffix = stripExt(writeApi) === 'index' ? '' : `/${stripExt(writeApi)}`;
  const publicSpec = (fromFile, f) => (paths.featuresAlias ? `${paths.featuresAlias}/${f}${apiSuffix}` : spec(fromFile, publicApiPath(f)));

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

  /**
   * Objetos literales que hacen de implementación de un puerto (típicamente dobles de prueba):
   * los que están tipados como el puerto (satisfies, as, anotación, tipo de retorno) o cuyos
   * miembros ya se declaran como Puerto["metodo"].
   */
  function objectFakesOf(port) {
    const isPortType = (node) => node?.getText() === port;
    return project
      .getSourceFiles()
      .filter((sf) => sf.getFullText().includes(port))
      .flatMap((sf) => sf.getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression))
      .filter((obj) => {
        const parent = obj.getParent();
        const typed =
          ((Node.isSatisfiesExpression(parent) || Node.isAsExpression(parent)) && isPortType(parent.getTypeNode())) ||
          (Node.isVariableDeclaration(parent) && isPortType(parent.getTypeNode())) ||
          (Node.isReturnStatement(parent) && isPortType(parent.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a))?.getReturnTypeNode?.()));
        const referencesPort = obj.getProperties().some((p) => Node.isPropertyAssignment(p) && p.getInitializer()?.getText().includes(`${port}["`));
        return typed || referencesPort;
      });
  }

  /** Miembro nuevo para un doble, copiando el estilo de sus vecinos: vi.fn<Puerto["x"]>() -> vi.fn<Puerto["nuevo"]>(). */
  function fakeMember(obj, port, method) {
    const sibling = obj
      .getProperties()
      .filter((p) => Node.isPropertyAssignment(p))
      .map((p) => p.getInitializer()?.getText() ?? '')
      .find((text) => text.includes(`${port}["`));
    const match = sibling?.match(/^([\s\S]*?\[")[^"]+("\][^(]*\(\))/);
    if (match) return `${match[1]}${method}${match[2]}`;
    return choices.tests === 'jest' ? 'jest.fn()' : 'vi.fn()';
  }

  // ---------- casos de uso nuevos: entidad, puerto, adaptadores, caso de uso, prueba ----------
  const paths_ = (uc) => ({
    entity: inFeature(uc.feature, layout.entities, `${fb('entity', uc.entity.name)}.ts`),
    repository: inFeature(uc.feature, layout.repositories, `${fb('port', uc.repository.name)}.ts`),
    useCase: inFeature(uc.feature, layout.useCases, `${fb('useCase', uc.className)}.ts`),
    test: inFeature(uc.feature, layout.useCases, `${fb('useCase', uc.className)}.test.ts`),
    http: inFeature(uc.feature, adaptersDir('http'), `${fb('adapter', uc.adapters.http)}.ts`),
    inMemory: inFeature(uc.feature, adaptersDir('in-memory'), `${fb('adapter', uc.adapters.inMemory)}.ts`),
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

    // Y a los dobles de prueba hechos con objetos literales ({ x: vi.fn<Puerto["x"]>() } satisfies Puerto)
    const fakes = objectFakesOf(uc.repository.name).filter((o) => !o.getProperty(uc.method));
    for (const obj of fakes) obj.addPropertyAssignment({ name: uc.method, initializer: fakeMember(obj, uc.repository.name, uc.method) });
    if (fakes.length) notes.push(`Se agregó ${uc.method} a ${fakes.length} doble(s) de prueba de ${uc.repository.name}.`);

    // Caso de uso + prueba
    createOnly(p.useCase, core.useCaseFile(uc, { repository: spec(p.useCase, p.repository), entity: spec(p.useCase, p.entity) }));
    if (choices.tests !== 'none') createOnly(p.test, core.useCaseTestFile(uc, { repository: spec(p.test, p.repository), useCase: spec(p.test, p.useCase) }, choices.tests));
  }

  // ---------- composition root: objeto container o funciones fábrica ----------
  // Cada conexión devuelve un "wiring" con lo que necesita la pantalla para usar el caso de uso:
  //   importName   lo que se importa (el container o la fábrica)
  //   useCaseExpr  la expresión que da la instancia (xContainer.prop / createXUseCase())
  //   executeType  el tipo de su execute, para los casts de entradas complejas
  //   file         el archivo de composición donde quedó
  const factoriesMode = config.composition === 'factories';
  const usesServerOnly = factoriesMode && Boolean(pkgDeps.next);

  /** Archivo de composición del feature. En modo fábricas prefiere composition.server.ts si existe. */
  function compositionPath(feature) {
    if (factoriesMode) {
      const serverFile = inFeature(feature, 'composition.server.ts');
      if (project.getSourceFile(serverFile) || fs.existsSync(serverFile)) return serverFile;
    }
    return inFeature(feature, layout.container);
  }

  function container(feature) {
    const file = compositionPath(feature);
    const varName = scan.feature(feature)?.container.varName ?? `${camel(feature)}Container`;
    const { sf } = getOrCreate(file, core.containerFile(varName, feature));
    const decl = sf.getVariableDeclarations().find((d) => Node.isObjectLiteralExpression(d.getInitializer())) ?? null;
    if (!decl) throw new Error(`${file} no tiene un objeto container exportado.`);
    return { sf, file, varName: decl.getName(), object: decl.getInitializer(), statement: decl.getVariableStatement() };
  }

  const findClass = (name) => project.getSourceFiles().flatMap((s) => s.getClasses()).find((k) => k.getName() === name);
  const requiredParams = (node) => (node?.getParameters() ?? []).filter((p) => !p.isOptional() && !p.hasInitializer());

  /** Adaptador para un puerto: prefiere el de la opción "adapter" y uno que se pueda crear sin argumentos. */
  function pickAdapter(portType) {
    const preferred = choices.adapter === 'in-memory' ? /^InMemory/ : /^(?!InMemory)/;
    const candidates = classesImplementing(portType).sort((a, b) => Number(!preferred.test(a.getName())) - Number(!preferred.test(b.getName())));
    return candidates.find((k) => requiredParams(k.getConstructors()[0]).length === 0) ?? null;
  }

  /** Conecta un caso de uso en el container (objeto) de su feature. */
  function wireContainer(feature, className, useCaseFile, deps) {
    const c = container(feature);
    const wiring = (prop) => ({
      importName: c.varName,
      useCaseExpr: `${c.varName}.${prop}`,
      executeType: `typeof ${c.varName}.${prop}.execute`,
      file: c.file,
    });
    for (const prop of c.object.getProperties()) {
      const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : null;
      if (init && Node.isNewExpression(init) && init.getExpression().getText() === className) return wiring(prop.getName());
    }
    const args = [];
    for (const dep of deps) {
      // 1) ¿ya hay una instancia en el container cuyo tipo implementa el puerto?
      const existingVar = c.sf.getVariableDeclarations().find((d) => {
        const init = d.getInitializer();
        if (!init || !Node.isNewExpression(init)) return false;
        return findClass(init.getExpression().getText())?.getImplements().some((i) => i.getExpression().getText() === dep.type);
      });
      if (existingVar) {
        args.push(existingVar.getName());
        continue;
      }
      // 2) Busca un adaptador que implemente el puerto
      const adapter = pickAdapter(dep.type);
      if (!adapter) {
        errors.push(`No hay ningún adaptador que implemente ${dep.type} y se pueda crear sin argumentos (dependencia de ${className}).`);
        return null;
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
    notes.push(`${className} conectado en ${feature}/${path.basename(c.file)} como "${prop}".`);
    return wiring(prop);
  }

  /**
   * Expresiones que el proyecto ya usa en sus fábricas para cada puerto, p. ej.
   * "LinkTokenStore" -> "links()", "OnboardingRepository" -> "new TerramodaCoreOnboardingRepository()".
   * Solo se aceptan expresiones que funcionan a nivel de módulo (nada de variables locales de otra fábrica).
   */
  function knownArgs(sf) {
    const known = new Map();
    const moduleLevel = (arg) =>
      [arg, ...arg.getDescendantsOfKind(SyntaxKind.Identifier)]
        .filter((id) => Node.isIdentifier(id) && !Node.isPropertyAccessExpression(id.getParent()))
        .every((id) =>
          (id.getSymbol()?.getDeclarations() ?? []).every((d) => d.getSourceFile() !== sf || !d.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a))),
        );
    for (const fn of sf.getFunctions()) {
      for (const expr of fn.getDescendantsOfKind(SyntaxKind.NewExpression)) {
        const params = findClass(expr.getExpression().getText())?.getConstructors()[0]?.getParameters() ?? [];
        expr.getArguments().forEach((arg, i) => {
          const type = params[i]?.getTypeNode()?.getText();
          if (type && !known.has(type) && moduleLevel(arg)) known.set(type, arg.getText());
        });
      }
    }
    return known;
  }

  /** Conecta un caso de uso con una función fábrica en composition.ts: export function createXUseCase(). */
  function wireFactory(feature, className, useCaseFile, deps) {
    const file = compositionPath(feature);
    const { sf } = getOrCreate(file, core.compositionFile(feature, { serverOnly: usesServerOnly }));
    const wiring = (name) => ({ importName: name, useCaseExpr: `${name}()`, executeType: `ReturnType<typeof ${name}>['execute']`, file });

    const existing = sf.getFunctions().find((fn) => fn.isExported() && createdClass(fn) === className);
    if (existing) {
      if (requiredParams(existing).length) {
        errors.push(`${existing.getName()} recibe parámetros y hexgen no sabe con qué llamarla: úsala a mano o crea una fábrica sin parámetros.`);
        return null;
      }
      return wiring(existing.getName());
    }

    const known = knownArgs(sf);
    const args = [];
    for (const dep of deps) {
      if (known.has(dep.type)) {
        args.push(known.get(dep.type));
        continue;
      }
      const adapter = pickAdapter(dep.type);
      if (!adapter) {
        errors.push(`No hay ningún adaptador que implemente ${dep.type} y se pueda crear sin argumentos (dependencia de ${className}).`);
        return null;
      }
      ensureImport(sf, spec(file, adapter.getSourceFile().getFilePath()), adapter.getName());
      args.push(`new ${adapter.getName()}()`);
    }
    let name = `create${className}`;
    while (sf.getFunction(name)) name += '2';
    sf.addFunction({ isExported: true, name, returnType: className, statements: `return new ${className}(${args.join(', ')});` });
    ensureImport(sf, spec(file, useCaseFile), className);
    notes.push(`${className} conectado en ${feature}/${path.basename(file)} con ${name}().`);
    return wiring(name);
  }

  const wire = factoriesMode ? wireFactory : wireContainer;

  /** Expone en la API pública del feature lo que usará la pantalla (container o fábricas) y sus tipos. */
  function exposePublicApi(feature, wirings, typeExports) {
    const file = publicApiPath(feature);
    const { sf } = getOrCreate(file, core.publicApiFile(feature, { serverOnly: usesServerOnly && /^server\./.test(path.basename(file)) }));
    const ensureExport = (moduleSpecifier, name, isTypeOnly) => {
      const decls = sf.getExportDeclarations().filter((d) => d.getModuleSpecifierValue() === moduleSpecifier);
      if (decls.some((d) => d.getNamedExports().some((n) => n.getName() === name))) return;
      const target = decls.find((d) => d.isTypeOnly() === isTypeOnly);
      if (target) target.addNamedExport(name);
      else sf.addExportDeclaration({ moduleSpecifier, namedExports: [name], isTypeOnly });
    };
    for (const w of wirings) ensureExport(spec(file, w.file), w.importName, false);
    for (const { name, file: target } of typeExports) ensureExport(spec(file, target), name, true);
  }

  // ---------- conectar todo lo que usará la pantalla ----------
  const used = [];
  for (const uc of plan.create) {
    if (!uc.files) continue;
    const wiring = wire(uc.feature, uc.className, uc.files.useCase, [{ type: uc.repository.name }]);
    if (!wiring) continue;
    used.push({ uc, ...wiring, useCaseFile: uc.files.useCase, fields: uc.input, complex: false, hasInput: Boolean(uc.paramsType) });
  }
  for (const uc of plan.reuse) {
    const wiring = wire(uc.feature, uc.className, uc.file, uc.deps);
    if (!wiring) continue;
    const fields = uc.input?.fields ?? [];
    if (uc.input && fields.length === 0) warnings.push(`${uc.className}.execute recibe "${uc.input.typeText}" (no es un objeto): revisa el input generado.`);
    used.push({
      uc,
      ...wiring,
      useCaseFile: uc.file,
      fields: fields.map(({ complex, ...f }) => f),
      complex: Boolean(uc.input) && (fields.length === 0 || fields.some((f) => f.complex)),
      hasInput: Boolean(uc.input),
    });
  }

  const byFeature = new Map();
  for (const u of used) {
    const entry = byFeature.get(u.uc.feature) ?? { wirings: new Map(), types: [] };
    entry.wirings.set(u.importName, u);
    entry.types.push({ name: u.uc.className, file: u.useCaseFile });
    if (u.uc.isNew && u.uc.output !== 'void') entry.types.push({ name: u.uc.entity.name, file: u.uc.files.entity });
    byFeature.set(u.uc.feature, entry);
  }
  for (const [feature, { wirings, types }] of byFeature) exposePublicApi(feature, [...wirings.values()], types);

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
        key: camel(base),
        importName: u.importName,
        useCaseExpr: u.useCaseExpr,
        executeType: u.executeType,
        kind,
        fields: u.fields,
        hasInput: u.hasInput,
        complex: u.complex,
        validation: choices.validation,
        zodMajor: zodMajorVersion(cwd),
        title: sentence(base),
        varName: uniqueName(kind === 'query' ? camel(noun) : camel(base)),
        apiPath: `/api/${kebab(u.uc.feature)}/${kebab(base)}`,
        hookName: `use${pascal(base)}`,
        actionName: `${camel(base)}Action`,
        formName: `${pascal(base)}Form`,
        formFile: fb('component', `${pascal(base)}Form`),
        containerSpec: ownFeature ? spec(probe, u.file) : publicSpec(probe, u.uc.feature),
        typeSpec: ownFeature ? spec(probe, u.useCaseFile) : publicSpec(probe, u.uc.feature),
      };
    });
    const queries = bindings.filter((b) => b.kind === 'query');
    const commands = bindings.filter((b) => b.kind === 'command');
    const opts = { styling: choices.styling, route: urlPath };

    const screenBase = fb('component', `${screen.pascal}Screen`);
    const screenFile = at(`${screenBase}.tsx`);
    if (choices.dataLayer === 'react-query') {
      createOnly(at('hooks.ts'), ui.hooksFile(screen, bindings));
      for (const b of commands) createOnly(at(`${b.formFile}.tsx`), ui.mutationFormFile(b, opts));
      createOnly(screenFile, ui.clientScreenFile(screen, queries, commands, opts));
      for (const b of bindings) {
        const routeFile = path.join(cwd, paths.appDir, 'api', kebab(b.feature), kebab(b.baseName), 'route.ts');
        createOnly(routeFile, ui.routeHandlerFile({ ...b, publicSpec: publicSpec(routeFile, b.feature) }));
      }
    } else {
      if (commands.length) {
        createOnly(at('action-state.ts'), ui.actionStateFile());
        createOnly(at('actions.ts'), ui.actionsFile(commands, opts));
        for (const b of commands) createOnly(at(`${b.formFile}.tsx`), ui.actionFormFile(b, opts));
      }
      createOnly(screenFile, ui.serverScreenFile(screen, queries, commands, opts));
    }

    // Ruta en app/
    const routeDir = path.join(cwd, paths.appDir, ...screen.route.split('/').filter(Boolean));
    const pagePath = path.join(routeDir, 'page.tsx');
    let providerSpec = null;
    if (choices.dataLayer === 'react-query' && !projectHasQueryProvider(cwd, paths)) {
      const providerBase = fb('provider', 'QueryProvider');
      const providerFile = path.join(cwd, paths.sharedDir, 'presentation', 'providers', `${providerBase}.tsx`);
      createOnly(providerFile, ui.queryProviderFile());
      providerSpec = paths.sharedAlias ? `${paths.sharedAlias}/presentation/providers/${providerBase}` : spec(pagePath, providerFile);
      notes.push('Se envolvió la página con QueryProvider. Si prefieres, muévelo a tu layout raíz y quítalo de la página.');
    }
    const screenSpec = paths.featuresAlias
      ? `${paths.featuresAlias}/${plan.feature}/${layout.screens}/${screen.kebab}/${screenBase}`
      : spec(pagePath, screenFile);
    createOnly(pagePath, ui.pageFile(screen, { screenSpec, dataLayer: choices.dataLayer, hasQueries: queries.length > 0, providerSpec }));
    createOnly(path.join(routeDir, 'loading.tsx'), ui.loadingFile());
    createOnly(path.join(routeDir, 'error.tsx'), ui.errorFile());
    notes.push(`Ruta: ${urlPath}`);
  }

  // ---------- dependencias que faltan ----------
  const deps = pkgDeps;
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

/** Versión mayor de zod instalada (o declarada en package.json). zod 4 cambió la forma de los mensajes. */
function zodMajorVersion(cwd) {
  const installed = readJson(path.join(cwd, 'node_modules', 'zod', 'package.json'))?.version;
  const pkg = readJson(path.join(cwd, 'package.json')) ?? {};
  const declared = { ...pkg.dependencies, ...pkg.devDependencies }.zod;
  const major = Number(String(installed ?? declared ?? '3').match(/\d+/)?.[0]);
  return Number.isFinite(major) ? major : 3;
}
