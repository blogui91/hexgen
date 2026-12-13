import fs from 'node:fs';
import path from 'node:path';
import { IndentationText, Node, Project, QuoteKind } from 'ts-morph';
import { inferKind, pascal } from './naming.mjs';

export const toPosix = (p) => p.split(path.sep).join('/');

/** Crea un proyecto ts-morph que solo carga las carpetas de features (rápido aunque el repo sea grande). */
export function createProject(cwd, config) {
  const tsConfigFilePath = path.join(cwd, 'tsconfig.json');
  const project = new Project({
    ...(fs.existsSync(tsConfigFilePath) ? { tsConfigFilePath } : { compilerOptions: { strict: true, jsx: 4 } }),
    skipAddingFilesFromTsConfig: true,
    manipulationSettings: {
      indentationText: IndentationText.TwoSpaces,
      quoteKind: QuoteKind.Single,
      useTrailingCommas: true,
    },
  });
  const featuresDir = toPosix(path.join(cwd, config.paths.featuresDir));
  project.addSourceFilesAtPaths([`${featuresDir}/**/*.ts`, `${featuresDir}/**/*.tsx`, `!${featuresDir}/**/*.d.ts`]);
  return project;
}

/** Clase que devuelve una función fábrica: `return new LoginUseCase(...)` -> "LoginUseCase" (solo el return de primer nivel). */
export function createdClass(fn) {
  const body = fn.getBody();
  if (!body || !Node.isBlock(body)) return null;
  for (const statement of body.getStatements()) {
    if (!Node.isReturnStatement(statement)) continue;
    const expr = statement.getExpression();
    if (expr && Node.isNewExpression(expr)) return expr.getExpression().getText();
  }
  return null;
}

const PRIMITIVES = ['string', 'number', 'boolean'];

/** Lee los campos de un tipo objeto (p. ej. el parámetro de execute) como [{name, type, optional, complex}] */
function readFields(type, node) {
  if (!type || !type.isObject() || type.isArray()) return null;
  return type.getProperties().map((symbol) => {
    const decl = symbol.getValueDeclaration() ?? symbol.getDeclarations()[0];
    const propType = symbol.getTypeAtLocation(node);
    const optional = symbol.isOptional?.() ?? Boolean(decl && Node.isPropertySignature(decl) && decl.hasQuestionToken());
    const base = propType.isUnion() ? propType.getUnionTypes().filter((t) => !t.isUndefined()) : [propType];
    let text = base.map((t) => (t.isBooleanLiteral() ? 'boolean' : t.getText())).filter((v, i, a) => a.indexOf(v) === i);
    const primitive = text.length === 1 && PRIMITIVES.includes(text[0]) ? text[0] : null;
    return { name: symbol.getName(), type: primitive ?? 'string', optional, complex: !primitive };
  });
}

/**
 * Analiza todas las features: casos de uso, entidades, puertos (repositorios), adaptadores y container.
 * Solo se leen nombres y firmas: es lo único que se comparte con la IA.
 */
export function scanProject(project, cwd, config) {
  const featuresRoot = path.join(cwd, config.paths.featuresDir);
  const { layout, useCaseSuffix } = config;
  const featureNames = fs.existsSync(featuresRoot)
    ? fs.readdirSync(featuresRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    : [];

  const features = featureNames.map((name) => {
    const dir = path.join(featuresRoot, name);
    const inDir = (sub) => toPosix(path.join(dir, sub)) + '/';
    const files = project.getSourceFiles().filter((sf) => toPosix(sf.getFilePath()).startsWith(toPosix(dir) + '/'));
    const under = (sub) => files.filter((sf) => toPosix(sf.getFilePath()).startsWith(inDir(sub)));

    const entities = under(layout.entities).flatMap((sf) =>
      [...sf.getInterfaces(), ...sf.getTypeAliases(), ...sf.getClasses()]
        .filter((d) => d.isExported())
        .map((d) => ({ name: d.getName(), file: sf.getFilePath() })),
    );

    const repositories = under(layout.repositories).flatMap((sf) =>
      sf.getInterfaces()
        .filter((i) => i.isExported())
        .map((i) => ({ name: i.getName(), file: sf.getFilePath(), methods: i.getMethods().map((m) => m.getName()) })),
    );

    const adapters = under(layout.adapters.split('/')[0]).flatMap((sf) =>
      sf.getClasses()
        .filter((c) => c.isExported())
        .map((c) => ({
          name: c.getName(),
          file: sf.getFilePath(),
          implements: c.getImplements().map((i) => i.getExpression().getText()),
        })),
    );

    // Composition root: objeto container ({ x: new XUseCase() }) o funciones fábrica (createXUseCase()).
    // composition.client.ts se ignora: arma servicios del navegador, no casos de uso de servidor.
    const candidates = [...new Set([layout.container, 'composition.server.ts', 'composition.ts', 'container.ts'])];
    const containerFile = path.join(dir, layout.container);
    const container = { file: containerFile, exists: false, varName: null, wired: new Map() };
    for (const sf of candidates.map((c) => project.getSourceFile(path.join(dir, c))).filter(Boolean)) {
      if (!container.exists) container.file = sf.getFilePath();
      container.exists = true;
      for (const decl of sf.getVariableDeclarations()) {
        const init = decl.getInitializer();
        if (!init || !Node.isObjectLiteralExpression(init)) continue;
        container.varName = decl.getName();
        for (const prop of init.getProperties()) {
          if (!Node.isPropertyAssignment(prop)) continue;
          const value = prop.getInitializer();
          if (value && Node.isNewExpression(value)) container.wired.set(value.getExpression().getText(), `${decl.getName()}.${prop.getName()}`);
        }
      }
      for (const fn of sf.getFunctions().filter((f) => f.isExported())) {
        const created = createdClass(fn);
        if (created && !container.wired.has(created)) container.wired.set(created, `${fn.getName()}()`);
      }
    }

    const useCases = under(layout.useCases.split('/')[0]).flatMap((sf) =>
      sf.getClasses()
        .filter((c) => c.isExported() && c.getMethod('execute') && (!useCaseSuffix || c.getName()?.endsWith(useCaseSuffix)))
        .map((c) => {
          const className = c.getName();
          const baseName = useCaseSuffix ? className.slice(0, -useCaseSuffix.length) : className;
          const execute = c.getMethod('execute');
          const param = execute.getParameters()[0];
          const ctor = c.getConstructors()[0];
          const description = c.getJsDocs().map((d) => d.getDescription().trim()).join(' ').trim();
          return {
            id: `${name}/${className}`,
            feature: name,
            className,
            baseName,
            file: sf.getFilePath(),
            description,
            kind: inferKind(baseName),
            deps: (ctor?.getParameters() ?? []).map((p) => ({ name: p.getName(), type: p.getTypeNode()?.getText() ?? p.getType().getText(p) })),
            input: param ? { typeText: param.getTypeNode()?.getText() ?? 'unknown', fields: readFields(param.getType(), param) ?? [] } : null,
            outputText: execute.getReturnTypeNode()?.getText() ?? execute.getReturnType().getText(execute),
            wiredAs: container.wired.get(className) ?? null,
          };
        }),
    );

    return { name, dir, entities, repositories, adapters, container, useCases };
  });

  const byId = new Map(features.flatMap((f) => f.useCases.map((u) => [u.id, u])));
  return { features, useCases: [...byId.values()], findUseCase: (id) => byId.get(id), feature: (n) => features.find((f) => f.name === n) };
}

/** Catálogo compacto (solo nombres y firmas) para mostrar o enviar a la IA local. */
export function catalogForAi(scan) {
  return scan.features.map((f) => ({
    feature: f.name,
    entities: f.entities.map((e) => e.name),
    repositories: f.repositories.map((r) => `${r.name} { ${r.methods.join(', ')} }`),
    useCases: f.useCases.map((u) => ({
      id: u.id,
      signature: `${u.className}.execute(${u.input ? `input: ${u.input.typeText}` : ''}): ${u.outputText}`,
      description: u.description || undefined,
    })),
  }));
}

export const featureLabel = (name) => pascal(name);
