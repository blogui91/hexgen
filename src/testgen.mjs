// hexgen test: pruebas unitarias para archivos que ya existen (hechos con hexgen o a mano).
// Un archivo = un archivo de prueba a su lado. El análisis y la validación son deterministas;
// la IA local solo escribe el cuerpo de las pruebas y cada intento pasa por tsc y por el runner.
import fs from 'node:fs';
import path from 'node:path';
import { Node, SyntaxKind } from 'ts-morph';
import { toPosix } from './scanner.mjs';
import { chatStream, extractCode } from './ai.mjs';
import { run, runFormatter, stripAnsi } from './format.mjs';

// ---------------------------------------------------------------- qué se puede probar

const SKIP_FILE = /(\.test|\.spec|\.d|\.stories)\.tsx?$|(^|\/)(composition(\.\w+)?|container|index|server|client)\.ts$/;
const HELPER_PATH = /(^|\/)(test-support|test-utils|testing|__mocks__|fixtures?)(\/|$)|(^|\/)[^/]*(fakes?|mocks?|builders?|fixtures?)\.tsx?$/i;

/** Archivo de prueba que le corresponde a un archivo: junto a él, mismo nombre + .test.ts */
export function testFileFor(file, ext = 'test') {
  return file.replace(/\.tsx?$/, `.${ext}.ts`);
}

/** ¿Ya tiene pruebas? Cuenta también las divididas por tema (archivo.tema.test.ts) y __tests__/. */
export function existingTests(file) {
  const dir = path.dirname(file);
  const base = path.basename(file).replace(/\.tsx?$/, '');
  const inDir = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []);
  const match = (name) => /\.(test|spec)\.tsx?$/.test(name) && (name.startsWith(`${base}.`) || name === `${base}.ts`);
  return [
    ...inDir(dir).filter(match).map((n) => path.join(dir, n)),
    ...inDir(path.join(dir, '__tests__')).filter(match).map((n) => path.join(dir, '__tests__', n)),
  ];
}

/**
 * Clasifica un archivo:
 *  use-case: clase con execute() → dobles para cada dependencia del constructor
 *  adapter:  clase de infrastructure → sin red real (fetch y env simulados)
 *  module:   funciones o clases de lógica pura (dominio, mappers, validadores) → tablas entrada/salida
 */
export function classify(sf) {
  const file = toPosix(sf.getFilePath());
  if (SKIP_FILE.test(file) || HELPER_PATH.test(file)) return { kind: null, reason: 'archivo de pruebas, de composición o API pública' };
  if (/\.tsx$/.test(file) || /\/presentation\//.test(file)) return { kind: null, reason: 'componentes y pantallas aún no están soportados' };
  const classes = sf.getClasses().filter((c) => c.isExported() && c.getName());
  const useCase = classes.find((c) => c.getMethod('execute'));
  if (useCase) return { kind: 'use-case', subject: useCase.getName() };
  if (classes.length && /\/infrastructure\//.test(file)) return { kind: 'adapter', subject: classes[0].getName() };
  const functions = exportedFunctions(sf);
  // Funciones de infraestructura que usan el framework (next/headers, fetch de un SDK…) son adaptadores: necesitan mocks.
  if (functions.length && /\/infrastructure\//.test(file) && (frameworkImports(sf).length || /\bfetch\(|\bimport\(\s*['"][^.'"]/.test(sf.getFullText()))) return { kind: 'adapter', subject: functions.map((f) => f.name).join(', ') };
  if (classes.length || functions.length) return { kind: 'module', subject: [...classes.map((c) => c.getName()), ...functions.map((f) => f.name)].join(', ') };
  return { kind: null, reason: 'solo declara tipos: no hay lógica que probar' };
}

// Módulos que no hacen E/S: no convierten un archivo en adaptador.
const PURE_PACKAGES = /^(zod|server-only|client-only|clsx|date-fns|uuid)(\/|$)/;
function frameworkImports(sf) {
  return sf
    .getImportDeclarations()
    .filter((i) => !i.isTypeOnly() && i.getNamedImports().some((n) => !n.isTypeOnly()))
    .filter((i) => {
      const target = i.getModuleSpecifierSourceFile();
      return !target || target.isInNodeModules() || target.isDeclarationFile(); // un alias del proyecto resuelve a un archivo local
    })
    .map((i) => i.getModuleSpecifierValue())
    .filter((spec) => !spec.startsWith('.') && !PURE_PACKAGES.test(spec));
}

function exportedFunctions(sf) {
  const out = sf.getFunctions().filter((f) => f.isExported() && f.getName()).map((f) => ({ name: f.getName(), node: f }));
  for (const v of sf.getVariableDeclarations()) {
    const init = v.getInitializer();
    if (v.isExported() && init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) out.push({ name: v.getName(), node: init });
  }
  return out;
}

/** Todos los archivos con lógica dentro de las features, con su clasificación y si ya tienen pruebas. */
export function listTargets(project, cwd, config) {
  const root = toPosix(path.join(cwd, config.paths.featuresDir)) + '/';
  return project
    .getSourceFiles()
    .filter((sf) => toPosix(sf.getFilePath()).startsWith(root))
    .map((sf) => {
      const file = sf.getFilePath();
      const rel = toPosix(path.relative(cwd, file));
      return { file, rel, feature: rel.slice(toPosix(config.paths.featuresDir).length + 1).split('/')[0], ...classify(sf), tests: existingTests(file) };
    })
    .filter((t) => t.kind)
    .sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Resuelve "Clase", "Clase.ts", "ruta/al/archivo.ts" o un nombre de caso de uso sin sufijo. */
export function resolveTarget(project, cwd, config, query) {
  const asPath = path.resolve(cwd, query);
  if (fs.existsSync(asPath) && fs.statSync(asPath).isFile()) {
    const sf = project.getSourceFile(asPath) ?? project.addSourceFileAtPath(asPath);
    const rel = toPosix(path.relative(cwd, asPath));
    return { file: asPath, rel, feature: '', ...classify(sf), tests: existingTests(asPath) };
  }
  const targets = listTargets(project, cwd, config);
  const q = query.replace(/\.tsx?$/, '').toLowerCase();
  const suffix = (config.useCaseSuffix ?? '').toLowerCase();
  return (
    targets.find((t) => t.subject?.split(', ').some((s) => [q, q + suffix].includes(s.toLowerCase()))) ??
    targets.find((t) => path.basename(t.file).replace(/\.tsx?$/, '').toLowerCase() === q) ??
    null
  );
}

// ---------------------------------------------------------------- contexto compacto

const relSpec = (fromDir, file) => {
  let spec = toPosix(path.relative(fromDir, file)).replace(/\.tsx?$/, '');
  if (!spec.startsWith('.')) spec = `./${spec}`;
  return spec;
};

const cap = (text, max) => (text.length > max ? `${text.slice(0, max)}\n// … (recortado)` : text);
const short = (text, max = 110) => {
  const one = text.replace(/\s+/g, ' ').trim().replace(/;$/, '');
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** Clase resumida: firma, propiedades, constructor y métodos públicos sin cuerpo. */
function compactClass(cls) {
  const head = cls.getText().slice(0, cls.getText().indexOf('{')).replace(/\s+/g, ' ').trim();
  const members = [];
  for (const m of cls.getMembers()) {
    if (Node.isMethodDeclaration(m) || Node.isGetAccessorDeclaration(m)) {
      if (m.hasModifier?.(SyntaxKind.PrivateKeyword) || m.getName().startsWith('#')) continue;
      const body = m.getBody()?.getText() ?? '';
      members.push(m.getText().replace(body, '').trim() + ';');
    } else if (Node.isConstructorDeclaration(m)) {
      members.push(`constructor(${m.getParameters().map((p) => p.getText()).join(', ')});`);
    } else if (Node.isPropertyDeclaration(m) && !m.hasModifier(SyntaxKind.PrivateKeyword)) {
      members.push(short(m.getText(), 160));
    }
  }
  return `${head} {\n${members.map((m) => `  ${short(m, 200)}`).join('\n')}\n}`;
}

/** Texto que se le muestra al modelo de una declaración: completa si es corta, si no solo la firma. */
function renderDeclaration(decl) {
  if (Node.isInterfaceDeclaration(decl) || Node.isTypeAliasDeclaration(decl) || Node.isEnumDeclaration(decl)) return cap(decl.getText(), 1400);
  if (Node.isFunctionDeclaration(decl)) {
    const text = decl.getText();
    if (text.length <= 900) return text;
    return text.replace(decl.getBody()?.getText() ?? '', '{ … }');
  }
  if (Node.isClassDeclaration(decl)) return decl.getText().length <= 900 ? decl.getText() : compactClass(decl);
  if (Node.isVariableDeclaration(decl)) {
    const statement = decl.getVariableStatement();
    const text = statement?.getText() ?? decl.getText();
    if (text.length <= 500) return text;
    const type = decl.getTypeNode()?.getText() ?? decl.getType().getText(decl);
    return `export const ${decl.getName()}: ${short(type, 300)};`;
  }
  return null;
}

const isLocal = (sf, cwd) => !sf.isInNodeModules() && !sf.isDeclarationFile() && toPosix(sf.getFilePath()).startsWith(toPosix(cwd) + '/');

/** Declaraciones (tipos, puertos, funciones) que usa un nodo, de otros archivos del proyecto. Hasta 2 niveles. */
function referencedDeclarations(root, cwd, budget = 6500) {
  const ownFile = root.getSourceFile().getFilePath();
  const seen = new Set();
  const picked = [];
  let used = 0;
  let level = [root];
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next = [];
    for (const node of level) {
      for (const id of node.getDescendantsOfKind(SyntaxKind.Identifier)) {
        let symbol = id.getSymbol();
        if (!symbol) continue;
        if (symbol.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
        for (const decl of symbol.getDeclarations()) {
          const sf = decl.getSourceFile();
          if (sf.getFilePath() === ownFile || !isLocal(sf, cwd) || HELPER_PATH.test(toPosix(sf.getFilePath()))) continue;
          const key = `${sf.getFilePath()}#${decl.getStart()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const text = renderDeclaration(decl);
          if (!text || used + text.length > budget) continue;
          used += text.length;
          picked.push({ file: sf.getFilePath(), text, depth });
          // Se sigue bajando por tipos y por funciones cortas (se mostraron completas): sus condiciones
          // deciden las ramas (p. ej. buildHandoffLink devuelve null según isPlausibleLinkToken).
          const fullFunction = Node.isFunctionDeclaration(decl) && text === decl.getText();
          if (Node.isInterfaceDeclaration(decl) || Node.isTypeAliasDeclaration(decl) || fullFunction) next.push(decl);
        }
      }
    }
    level = next;
  }
  return picked;
}

/** Ayudantes de prueba del proyecto (fakes, builders, constantes) que mencionan los tipos en juego. */
function relevantHelpers(project, cwd, config, file, typeNames, withConstants, budget = 3000) {
  const featureRoot = toPosix(path.join(cwd, config.paths.featuresDir)) + '/';
  const rel = toPosix(file).slice(featureRoot.length);
  const feature = rel.split('/')[0];
  const roots = [`${featureRoot}${feature}/`, toPosix(path.join(cwd, config.paths.sharedDir)) + '/'];
  const files = project
    .getSourceFiles()
    .filter((sf) => HELPER_PATH.test(toPosix(sf.getFilePath())) && !/\.(test|spec)\.tsx?$/.test(sf.getFilePath()))
    .filter((sf) => roots.some((r) => toPosix(sf.getFilePath()).startsWith(r)));
  const picked = [];
  let used = 0;
  for (const sf of files) {
    for (const [name, decls] of sf.getExportedDeclarations()) {
      const decl = decls[0];
      const full = decl.getText();
      const mentions = typeNames.some((t) => new RegExp(`\\b${t}\\b`).test(full));
      // Constantes cortas (p. ej. LINK_TOKEN) solo para casos de uso: en módulos puros son ruido.
      const smallConst = withConstants && Node.isVariableDeclaration(decl) && full.length < 160;
      if (!mentions && !smallConst) continue;
      const text = Node.isClassDeclaration(decl) ? (full.length <= 700 ? full : compactClass(decl)) : renderDeclaration(decl);
      if (!text || used + text.length > budget) continue;
      used += text.length;
      picked.push({ file: sf.getFilePath(), name, text, decl });
    }
  }
  return picked;
}

/** Una prueba vecina como ejemplo de estilo, recortada a sus primeros casos. */
function styleExample(file, deps, max = 1500) {
  const dir = path.dirname(file);
  const candidates = fs
    .readdirSync(dir)
    .filter((n) => /\.(test|spec)\.ts$/.test(n))
    .map((n) => {
      const text = fs.readFileSync(path.join(dir, n), 'utf8');
      return { file: path.join(dir, n), text, score: deps.filter((d) => text.includes(d)).length };
    })
    .sort((a, b) => b.score - a.score || a.text.length - b.text.length);
  const best = candidates[0];
  if (!best) return null;
  // Corta antes del segundo it(...): basta para ver imports, setup y estilo de aserciones.
  const lines = best.text.split('\n');
  let its = 0;
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(it|test)(\.each)?\s*[(<]/.test(lines[i]) && ++its === 2) {
      cut = i;
      break;
    }
  }
  let text = lines.slice(0, cut).join('\n');
  if (cut < lines.length) text += '\n  // … más pruebas\n});';
  return { file: best.file, text: cap(text, max) };
}

// ---------------------------------------------------------------- comportamientos

/** Inventario determinista de ramas de una función: lo que cada prueba debe cubrir. */
function behaviorsOf(body, label = '') {
  if (!body) return [];
  const out = [];
  const pre = label ? `${label}: ` : '';
  for (const node of body.getDescendants()) {
    if (Node.isIfStatement(node)) {
      out.push(`${pre}si ${short(node.getExpression().getText(), 80)} → ${short(node.getThenStatement().getText(), 90)}`);
      const otherwise = node.getElseStatement();
      if (otherwise && !Node.isIfStatement(otherwise)) out.push(`${pre}si no → ${short(otherwise.getText(), 90)}`);
    } else if (Node.isCatchClause(node)) {
      out.push(`${pre}si algo del try falla → ${short(node.getBlock().getText(), 90)}`);
    } else if (Node.isCaseClause(node)) {
      out.push(`${pre}caso ${short(node.getExpression().getText(), 60)} → ${short(node.getStatements().map((s) => s.getText()).join(' '), 80)}`);
    } else if (Node.isConditionalExpression(node)) {
      out.push(`${pre}${short(node.getCondition().getText(), 60)} ? ${short(node.getWhenTrue().getText(), 40)} : ${short(node.getWhenFalse().getText(), 40)} (ambos lados)`);
    }
  }
  const statements = Node.isBlock(body) ? body.getStatements() : [];
  const last = statements.at(-1);
  if (last && (Node.isReturnStatement(last) || Node.isThrowStatement(last))) out.push(`${pre}camino principal → ${short(last.getText(), 110)}`);
  else if (!Node.isBlock(body)) out.push(`${pre}devuelve ${short(body.getText(), 110)}`);
  else if (!out.length) out.push(`${pre}camino principal`);
  return out;
}

/** Llamadas a dependencias (this.x.y(...)) que conviene verificar. */
function interactionsOf(body) {
  if (!body) return [];
  return [
    ...new Set(
      body
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .map((c) => c.getText())
        .filter((t) => /^this\.\w+\.\w+\(/.test(t))
        .map((t) => short(t, 100)),
    ),
  ];
}

// ---------------------------------------------------------------- esqueleto determinista

const sampleFor = (name, type) => {
  if (/^string$/.test(type)) {
    if (/url|origin|endpoint|base/i.test(name)) return `'https://example.test'`;
    if (/email/i.test(name)) return `'ana@example.test'`;
    return `'${name}-de-prueba'`;
  }
  if (/^number$/.test(type)) return '1';
  if (/^boolean$/.test(type)) return 'true';
  return null;
};

function analyzeDeps(cls, testDir, helpers, framework) {
  const ctor = cls.getConstructors()[0];
  const sf = cls.getSourceFile();
  const importOf = new Map();
  for (const imp of sf.getImportDeclarations()) {
    for (const n of imp.getNamedImports()) importOf.set(n.getAliasNode()?.getText() ?? n.getName(), { name: n.getName(), spec: imp.getModuleSpecifierValue(), typeOnly: imp.isTypeOnly() || n.isTypeOnly() });
  }
  return (ctor?.getParameters() ?? []).map((param) => {
    const name = param.getName();
    const typeText = param.getTypeNode()?.getText() ?? param.getType().getText(param);
    const type = param.getType();
    const sample = sampleFor(name, typeText);
    if (sample) return { name, typeText, init: sample, imports: [] };
    const typeIds = (param.getTypeNode()?.getDescendantsOfKind(SyntaxKind.Identifier) ?? []).map((i) => i.getText()).filter((i) => importOf.has(i));
    const imports = typeIds.map((id) => ({ ...importOf.get(id), local: id }));
    // 1) un ayudante del proyecto que ya fabrica ese puerto
    const helper = helpers.find(({ decl }) => {
      if (Node.isFunctionDeclaration(decl)) return decl.getParameters().every((p) => p.isOptional() || p.hasInitializer()) && new RegExp(`satisfies ${typeText}\\b|\\):\\s*${typeText}\\b`).test(decl.getText());
      if (Node.isClassDeclaration(decl)) return decl.getImplements().some((i) => i.getText() === typeText) && (decl.getConstructors()[0]?.getParameters() ?? []).every((p) => p.isOptional() || p.hasInitializer());
      return false;
    });
    if (helper) return { name, typeText, init: Node.isClassDeclaration(helper.decl) ? `new ${helper.name}()` : `${helper.name}()`, imports, helper };
    // 2) un doble con vi.fn() tipado por cada método
    const fn = framework === 'jest' ? 'jest.fn' : 'vi.fn';
    const props = type.getProperties();
    const methods = props.filter((p) => p.getTypeAtLocation(param).getCallSignatures().length);
    if (props.length && methods.length === props.length && type.isInterface()) {
      const body = methods.map((m) => `    ${m.getName()}: ${fn}<${typeText}['${m.getName()}']>(),`).join('\n');
      return { name, typeText, init: `{\n${body}\n  } satisfies ${typeText}`, imports };
    }
    if (type.getCallSignatures().length) return { name, typeText, init: `${fn}<${typeText}>()`, imports };
    const body = methods.map((m) => `    ${m.getName()}: ${fn}(),`).join('\n');
    return { name, typeText, init: `{\n${body}\n  } as unknown as ${typeText}`, imports };
  });
}

function skeletonFor(info) {
  const { kind, framework, subjectSpec } = info;
  const lines = [];
  const imports = new Map(); // spec -> { names:Set, typeOnly }
  const addImport = (spec, name, typeOnly) => {
    const key = `${typeOnly ? 'type:' : ''}${spec}`;
    if (!imports.has(key)) imports.set(key, { spec, typeOnly, names: new Set() });
    imports.get(key).names.add(name);
  };
  const vitestNames = new Set(['describe', 'it']);
  if (kind === 'use-case') {
    for (const d of info.deps) {
      if (!d.helper) for (const imp of d.imports) addImport(imp.spec, imp.name, true);
      if (d.helper) addImport(relSpec(info.testDir, d.helper.file), d.helper.name, false);
      if (/\bvi\.fn\b/.test(d.init)) vitestNames.add('vi');
    }
    addImport(subjectSpec, info.subject, false);
    lines.push('function setup() {');
    for (const d of info.deps) lines.push(`  const ${d.name} = ${d.init};`);
    lines.push(`  const useCase = new ${info.subject}(${info.deps.map((d) => d.name).join(', ')});`);
    lines.push(`  return { ${[...info.deps.map((d) => d.name), 'useCase'].join(', ')} };`);
    lines.push('}', '');
  } else {
    for (const s of info.subject.split(', ')) addImport(subjectSpec, s, false);
  }
  lines.push(`describe('${info.subject.split(', ')[0]}', () => {`);
  for (const b of info.behaviors) lines.push(`  it.todo(${JSON.stringify(b)});`);
  lines.push('});', '');
  const header = framework === 'jest' ? [] : [`import { ${[...vitestNames].sort().join(', ')} } from 'vitest';`];
  for (const { spec, typeOnly, names } of imports.values()) header.push(`import ${typeOnly ? 'type ' : ''}{ ${[...names].join(', ')} } from '${spec}';`);
  return `${header.join('\n')}\n\n${lines.join('\n')}`;
}

// ---------------------------------------------------------------- análisis completo

export function analyzeFile(project, cwd, config, target) {
  const sf = project.getSourceFile(target.file) ?? project.addSourceFileAtPath(target.file);
  const testFile = target.tests[0] ?? testFileFor(target.file, testExtension(cwd, config));
  const testDir = path.dirname(testFile);
  const framework = detectFramework(cwd, config);
  const subjectSpec = relSpec(testDir, target.file);
  const info = { ...target, sf, testFile, testDir, framework, subjectSpec, existing: target.tests[0] ? fs.readFileSync(target.tests[0], 'utf8') : null };

  let roots = [sf];
  if (target.kind === 'use-case' || (target.kind === 'adapter' && sf.getClass(target.subject))) {
    const cls = sf.getClass(target.subject);
    roots = [cls];
    const methods = target.kind === 'use-case' ? [cls.getMethod('execute'), ...cls.getMethods().filter((m) => m.hasModifier(SyntaxKind.PrivateKeyword))] : cls.getMethods().filter((m) => !m.hasModifier(SyntaxKind.PrivateKeyword));
    info.behaviors = methods.flatMap((m) => behaviorsOf(m.getBody(), target.kind === 'adapter' || m.getName() !== 'execute' ? m.getName() : ''));
    info.interactions = interactionsOf(cls.getMethod('execute')?.getBody());
    // Sin try/catch, un fallo de la dependencia debe llegar intacto a quien llama: también es comportamiento.
    const executeBody = cls.getMethod('execute')?.getBody();
    if (target.kind === 'use-case' && executeBody && !executeBody.getDescendantsOfKind(SyntaxKind.CatchClause).length && info.interactions.length) {
      info.behaviors.push(`si ${info.interactions.at(-1)} falla → el error se propaga sin cambios`);
    }
  } else {
    info.behaviors = exportedFunctions(sf).flatMap((f) => behaviorsOf(f.node.getBody(), f.name));
    for (const c of sf.getClasses().filter((c) => c.isExported())) info.behaviors.push(...c.getMethods().filter((m) => !m.hasModifier(SyntaxKind.PrivateKeyword)).flatMap((m) => behaviorsOf(m.getBody(), `${c.getName()}.${m.getName()}`)));
    info.interactions = [];
  }
  info.behaviors = info.behaviors.slice(0, 12);
  info.envAtLoad = readsEnvAtLoad(sf);

  const related = referencedDeclarations(roots[0], cwd);
  const declName = (r) => r.text.match(/(?:interface|type|class|enum|function|const)\s+(\w+)/)?.[1];
  const typeNames = [...new Set(related.map(declName).filter(Boolean))];
  // Solo los ayudantes de lo que el archivo usa directamente (sus puertos y tipos de primer nivel):
  // el resto engorda el prompt y en CPU cada token de contexto cuesta.
  const focus = [...new Set(related.filter((r) => r.depth === 0).map(declName).filter(Boolean))];
  info.helpers = relevantHelpers(project, cwd, config, target.file, focus, target.kind === 'use-case');
  info.related = related;
  info.deps = target.kind === 'use-case' ? analyzeDeps(sf.getClass(target.subject), testDir, info.helpers, framework) : [];
  info.example = info.existing ? null : styleExample(target.file, typeNames);
  info.skeleton = skeletonFor(info);
  return info;
}

/** ¿Lee process.env al cargarse (fuera de funciones)? Entonces cada prueba necesita reimportar el módulo. */
function readsEnvAtLoad(sf) {
  return sf
    .getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)
    .some((p) => /^process\.env\b/.test(p.getText()) && !p.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a) || Node.isArrowFunction(a) || Node.isFunctionExpression(a)));
}

function detectFramework(cwd, config) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.vitest) return 'vitest';
    if (deps.jest) return 'jest';
  } catch {}
  return config.choices.tests === 'jest' ? 'jest' : 'vitest';
}

function testExtension(cwd, config) {
  const root = path.join(cwd, config.paths.featuresDir);
  let test = 0;
  let spec = 0;
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (/\.test\.tsx?$/.test(e.name)) test++;
      else if (/\.spec\.tsx?$/.test(e.name)) spec++;
    }
  };
  walk(root);
  return spec > test ? 'spec' : 'test';
}

// ---------------------------------------------------------------- prompt

const KIND_RULES = {
  'use-case': `- Build the use case with a double for EVERY constructor parameter: prefer the helpers listed; otherwise vi.fn<Port["method"]>() typed as the port.
- For each behavior assert BOTH the result (resolves/rejects) AND the calls to the doubles (toHaveBeenCalledWith, not.toHaveBeenCalled).
- Never vi.mock modules; the doubles are enough.`,
  adapter: `- This is infrastructure: never touch the real network, disk or services.
- Stub fetch exactly like this (typed, no casts), stubbing inside beforeEach so every test gets it:
    const fetchMock = vi.fn<typeof fetch>();
    beforeEach(() => vi.stubGlobal("fetch", fetchMock));
    fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(init?.method).toBe("POST");
- Env vars with vi.stubEnv. In afterEach call vi.unstubAllGlobals() and vi.unstubAllEnvs().
- Framework modules (next/headers, next/navigation…) are replaced with vi.mock, typed like this (no any):
    vi.mock("next/headers", () => ({ cookies: vi.fn() }));
    import { cookies } from "next/headers";
    const store = { get: vi.fn(), set: vi.fn() };
    vi.mocked(cookies).mockResolvedValue(store as unknown as Awaited<ReturnType<typeof cookies>>);
- For each public method assert the request (URL, method, body) AND how the response is mapped, including error responses.`,
  module: `- Pure logic: no mocks. Prefer it.each tables of input → expected output.
- If it reads process.env use vi.stubEnv(name, value) and call vi.unstubAllEnvs() in afterEach; never assign process.env directly.
- Only assert behavior you can derive from the code shown; if unsure what a built-in (URL, Date, Intl…) does with an input, leave that input out.
- Cover the edge cases of each behavior (empty, missing, invalid values).`,
};

function systemPrompt(info) {
  const runner = info.framework === 'jest' ? 'Jest (globals describe/it/expect/jest)' : 'Vitest (import { describe, it, expect, vi } from "vitest")';
  const mode = info.existing
    ? `The test file already exists. Reply ONLY with what to ADD: needed import lines plus new it()/test() blocks for behaviors that are not covered yet. Do not repeat existing tests. If everything is covered reply with an empty code block.`
    : `Reply with the COMPLETE test file.`;
  const envAtLoad = info.envAtLoad
    ? `\n- This file reads process.env WHEN IT LOADS (top-level code), so a static import freezes the value. In each test: vi.resetModules(); vi.stubEnv(...); then const mod = await import("${info.subjectSpec}"); and assert on mod. Do not import it statically.`
    : '';
  return `You write unit tests with ${runner} for ONE TypeScript file of a project with hexagonal architecture.
Rules:
${KIND_RULES[info.kind]}${envAtLoad}
- One it() per behavior listed. Name each test with a plain Spanish sentence about the behavior (no code in the name).
- Strict TypeScript: never use any, @ts-ignore or @ts-expect-error. Test values must match the types shown.
- Import only from the test framework and from the exact import paths shown.
- No it.only, it.skip, it.todo, snapshots or real timers.
${mode}
Reply with a single \`\`\`ts code block and nothing else.`;
}

function userPrompt(info, cwd) {
  const out = [];
  out.push(`Test file: ${toPosix(path.relative(cwd, info.testFile))}`);
  out.push(`\n## File under test (import from "${info.subjectSpec}")\n\`\`\`ts\n${cap(info.sf.getFullText().trim(), 5000)}\n\`\`\``);
  const byFile = new Map();
  for (const r of info.related) {
    if (!byFile.has(r.file)) byFile.set(r.file, []);
    byFile.get(r.file).push(r.text);
  }
  if (byFile.size) {
    out.push('\n## Types and functions it uses');
    out.push('```ts');
    for (const [file, texts] of byFile) out.push(`// import from "${relSpec(info.testDir, file)}"\n${texts.join('\n')}`);
    out.push('```');
  }
  if (info.helpers.length) {
    out.push('\n## Test helpers of the project (use them instead of writing new doubles)');
    out.push('```ts');
    const hb = new Map();
    for (const h of info.helpers) {
      if (!hb.has(h.file)) hb.set(h.file, []);
      hb.get(h.file).push(h.text);
    }
    for (const [file, texts] of hb) out.push(`// import from "${relSpec(info.testDir, file)}"\n${texts.join('\n')}`);
    out.push('```');
  }
  if (info.existing) {
    out.push(`\n## Existing test file (keep it; only add what is missing)\n\`\`\`ts\n${cap(info.existing.trim(), 5000)}\n\`\`\``);
  } else {
    if (info.example) out.push(`\n## Style of the project (another test, follow its conventions)\n\`\`\`ts\n${info.example.text}\n\`\`\``);
    if (info.kind === 'use-case') out.push(`\n## Starting point (imports and doubles are correct; replace every it.todo with a real test)\n\`\`\`ts\n${info.skeleton.trim()}\n\`\`\``);
  }
  out.push('\n## Behaviors to cover');
  info.behaviors.forEach((b, i) => out.push(`${i + 1}. ${b}`));
  if (info.interactions.length) out.push(`\nCalls to verify: ${info.interactions.join('; ')}`);
  return out.join('\n');
}

export function buildMessages(info, cwd) {
  return [
    { role: 'system', content: systemPrompt(info) },
    { role: 'user', content: userPrompt(info, cwd) },
  ];
}

// ---------------------------------------------------------------- validación

/** Reglas que tsc no ve: sin any, sin .only/.skip/.todo, cada prueba con expect, sin mockear el archivo probado. */
export function staticProblems(code, info) {
  const problems = [];
  if (/(:\s*any\b|\bas\s+any\b|<any>)/.test(code)) problems.push('Uses the type any. Use the real types shown.');
  if (/\b(globalThis|global|window)\.\w+\s*=[^=]/.test(code) || /process\.env\.\w+\s*=[^=]/.test(code)) problems.push('Assigns a global or process.env directly. Use vi.stubGlobal / vi.stubEnv so they are restored after each test.');
  if (/@ts-(ignore|expect-error|nocheck)/.test(code)) problems.push('Uses @ts-ignore/@ts-expect-error. Fix the types instead.');
  if (/\b(it|test|describe)\.(only|skip|todo)\b/.test(code)) problems.push('Contains .only/.skip/.todo: every behavior needs a real test.');
  const base = path.basename(info.file).replace(/\.tsx?$/, '');
  if (new RegExp(`(vi|jest)\\.mock\\([^)]*${base.replace(/\./g, '\\.')}['"]`).test(code)) problems.push('Mocks the file under test. Test the real code.');
  if (info.kind === 'use-case' && !info.existing && !/\.execute\(/.test(code)) problems.push('Never calls execute().');
  return problems;
}

/** Cuenta los it()/test() y señala los que no tienen ninguna aserción. */
function testBlocks(project, code, fileName) {
  const sf = project.createSourceFile(fileName, code, { overwrite: true });
  const blocks = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression().getText();
    if (!/^(it|test)$/.test(callee) && !/^(it|test)\.each\(/.test(callee)) continue;
    const [name, fn] = call.getArguments();
    blocks.push({ name: name ? short(name.getText(), 80) : '?', hasExpect: Boolean(fn && /\bexpect\b|\.rejects|\.resolves/.test(fn.getText())) });
  }
  // vi.stubGlobal/stubEnv fuera de beforeEach o de la prueba + unstubAll* en afterEach = solo la primera prueba lo ve.
  const misplacedStubs = /unstubAll(Globals|Envs)/.test(code)
    ? sf
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .filter((c) => /^vi\.stub(Global|Env)$/.test(c.getExpression().getText()))
        .filter((c) => !c.getAncestors().some((a) => Node.isCallExpression(a) && /^(beforeEach|it|test)(\.each\(.*\))?$/s.test(a.getExpression().getText())))
        .map((c) => short(c.getText(), 60))
    : [];
  project.removeSourceFile(sf);
  blocks.misplacedStubs = misplacedStubs;
  return blocks;
}

function typeErrors(project, testFile, code) {
  const sf = project.createSourceFile(testFile, code, { overwrite: true });
  const diags = sf.getPreEmitDiagnostics().filter((d) => d.getSourceFile()?.getFilePath() === sf.getFilePath());
  return diags.slice(0, 12).map((d) => {
    const msg = d.getMessageText();
    const text = typeof msg === 'string' ? msg : msg.getMessageText();
    return `line ${d.getLineNumber() ?? '?'}: ${short(text, 300)}`;
  });
}

export function runTests(cwd, framework, testFile) {
  const shell = process.platform === 'win32';
  const rel = toPosix(path.relative(cwd, testFile));
  const arg = shell ? `"${rel}"` : rel;
  const args = framework === 'jest' ? ['--no-install', 'jest', '--runTestsByPath', arg] : ['--no-install', 'vitest', 'run', arg];
  const r = run(cwd, args, { timeout: 240000, env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' } });
  const output = stripAnsi(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
  const noTests = /No test files? found/i.test(output);
  const passed = output.match(/Tests\s+(?:(\d+) failed \| )?(\d+) passed/);
  return { ok: r.status === 0 && !noTests, noTests, output, passed: passed ? Number(passed[2]) : 0, failed: passed?.[1] ? Number(passed[1]) : 0 };
}

/** Lo esencial de la salida del runner para devolvérselo al modelo (sin el ruido de rutas y tiempos). */
function failureSummary(output) {
  const lines = output.split('\n');
  const start = lines.findIndex((l) => /FAIL|Failed Tests|AssertionError|Error:|TypeError|ReferenceError/.test(l));
  const slice = (start >= 0 ? lines.slice(start) : lines.slice(-50)).filter((l) => !/^\s*(at |❯ .*node_modules|Duration|Start at|Transform|RUN )/.test(l));
  return cap(slice.join('\n').trim(), 3500);
}

// ---------------------------------------------------------------- combinar (archivo de prueba existente)

/** Agrega imports, ayudantes y pruebas nuevas al archivo existente sin tocar las pruebas que ya están. */
export function mergeAdditions(project, testFile, original, addition) {
  const base = project.createSourceFile(testFile, original, { overwrite: true });
  const add = project.createSourceFile(`${testFile}.addition.ts`, addition, { overwrite: true });
  let added = 0;
  for (const imp of add.getImportDeclarations()) {
    const spec = imp.getModuleSpecifierValue();
    const typeOnly = imp.isTypeOnly();
    const target = base.getImportDeclarations().find((i) => i.getModuleSpecifierValue() === spec && i.isTypeOnly() === typeOnly);
    const names = imp.getNamedImports().map((n) => n.getText());
    if (target) {
      const have = new Set(target.getNamedImports().map((n) => n.getText()));
      for (const n of names) if (!have.has(n)) target.addNamedImport(n);
    } else if (names.length || imp.getDefaultImport()) {
      base.addImportDeclaration({ moduleSpecifier: spec, isTypeOnly: typeOnly, namedImports: names, defaultImport: imp.getDefaultImport()?.getText() });
    }
  }
  const describe = base.getStatements().find((s) => Node.isExpressionStatement(s) && /^describe\(/.test(s.getText()));
  const describeBody = describe?.getFirstDescendantByKind(SyntaxKind.ArrowFunction)?.getBody() ?? describe?.getFirstDescendantByKind(SyntaxKind.FunctionExpression)?.getBody();
  const existingNames = new Set(base.getStatements().map((s) => (Node.isFunctionDeclaration(s) ? s.getName() : Node.isVariableStatement(s) ? s.getDeclarations()[0]?.getName() : null)).filter(Boolean));
  const tests = [];
  for (const s of add.getStatements()) {
    if (Node.isImportDeclaration(s)) continue;
    const text = s.getText();
    if (Node.isExpressionStatement(s) && /^describe\(/.test(text)) {
      const inner = s.getFirstDescendantByKind(SyntaxKind.ArrowFunction)?.getBody();
      if (inner && Node.isBlock(inner)) tests.push(...inner.getStatements().map((x) => x.getText()));
    } else if (Node.isExpressionStatement(s)) {
      tests.push(text);
    } else {
      const name = Node.isFunctionDeclaration(s) ? s.getName() : Node.isVariableStatement(s) ? s.getDeclarations()[0]?.getName() : null;
      if (name && existingNames.has(name)) continue;
      base.insertStatements(base.getImportDeclarations().length, text);
    }
  }
  for (const t of tests) {
    if (/^\s*(it|test)(\.each)?\s*[(<]/.test(t)) added++;
    if (describeBody && Node.isBlock(describeBody)) describeBody.addStatements(t);
    else base.addStatements(t);
  }
  const text = base.getFullText();
  project.removeSourceFile(add);
  return { text, added };
}

// ---------------------------------------------------------------- bucle principal

/**
 * Genera (o completa) la prueba de un archivo. Nada queda escrito si no pasa tsc y el runner:
 * en ese caso el último intento se guarda como borrador en .hexgen/borradores/.
 * hooks: { progress(text), log(text) }
 */
export async function generateTest({ project, cwd, config, info, model, think, attempts = 3, hooks }) {
  const ai = config.ai;
  const messages = buildMessages(info, cwd);
  const promptChars = messages.reduce((n, m) => n + m.content.length, 0);
  let lastCode = null;
  let lastProblems = [];
  let previousFailing = [];
  let dropped = [];

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const started = Date.now();
    const raw = await chatStream({
      ai,
      model,
      think,
      numCtx: ai.tests?.numCtx,
      messages,
      onProgress: ({ phase, tokens, tokensPerSecond }) => {
        const label = phase === 'reading' ? `leyendo el contexto (~${Math.round(promptChars / 3.5)} tokens)` : phase === 'thinking' ? `pensando… ${tokens} tokens` : `escribiendo… ${tokens} tokens${tokensPerSecond ? ` (${tokensPerSecond.toFixed(1)}/s)` : ''}`;
        hooks.progress(`Intento ${attempt}/${attempts} · ${label}`);
      },
    });
    const secs = Math.round((Date.now() - started) / 1000);
    messages.push({ role: 'assistant', content: raw });
    let code = extractCode(raw);

    if (info.existing) {
      if (!code.trim()) return { status: 'nothing', secs };
      const merged = mergeAdditions(project, info.testFile, info.existing, code);
      if (!merged.added) return { status: 'nothing', secs };
      code = merged.text;
    }
    code = dropUnusedFrameworkImports(fixVitestTypeNamespace(code));
    lastCode = code;

    hooks.progress(`Intento ${attempt}/${attempts} · revisando tipos`);
    const problems = [...staticProblems(code, info)];
    const blocks = testBlocks(project, code, `${info.testFile}.blocks.ts`);
    if (!blocks.length) problems.push('There are no it()/test() blocks.');
    const empty = blocks.filter((b) => !b.hasExpect);
    if (empty.length) problems.push(`These tests have no assertion: ${empty.map((b) => b.name).join(', ')}`);
    if (blocks.misplacedStubs?.length) problems.push(`${blocks.misplacedStubs.join(', ')} runs outside beforeEach/the test while afterEach undoes it: only the first test would see it. Move it into beforeEach.`);
    const tsErrors = typeErrors(project, info.testFile, code);
    if (tsErrors.length) problems.push(`TypeScript errors:\n${tsErrors.join('\n')}`);

    let run = null;
    if (!problems.length) {
      hooks.progress(`Intento ${attempt}/${attempts} · corriendo ${info.framework}`);
      fs.writeFileSync(info.testFile, code);
      run = runTests(cwd, info.framework, info.testFile);
      if (run.noTests) {
        restore(info);
        return { status: 'failed', secs, problems: [`${info.framework} no encontró el archivo de prueba: revisa "include" en su configuración.`], code };
      }
      if (!run.ok) {
        // Si el modelo insiste en una aserción que el código contradice (mismo fallo dos veces, o último intento),
        // se quitan solo esas pruebas y se conservan las que pasan. Se reportan: pueden ser un error del modelo o un bug real.
        const failing = failedTestNames(run.output);
        // Solo se descarta lo que el código contradice (AssertionError). Un TypeError/ReferenceError es una prueba rota.
        const contradicted = failing.length && failing.every((name) => /AssertionError|expected .* to /i.test(reasonFor(run.output, name)));
        const stuck = attempt === attempts || (failing.length && failing.every((n) => previousFailing.includes(n)));
        if (stuck && contradicted && run.passed > 0) {
          const pruned = removeTests(project, info, code, failing);
          if (pruned) {
            const failOutput = run.output;
            fs.writeFileSync(info.testFile, pruned);
            const rerun = runTests(cwd, info.framework, info.testFile);
            if (rerun.ok) {
              code = pruned;
              run = rerun;
              dropped = failing.map((name) => ({ name, reason: reasonFor(failOutput, name) }));
            }
          }
        }
        if (!run.ok) {
          previousFailing = failing;
          problems.push(`Test run failed:\n${failureSummary(run.output)}`);
        }
      }
    }

    if (!problems.length) {
      const fmt = runFormatter(cwd, config.choices.format, [info.testFile], { unsafe: !info.existing });
      if (fmt.ran && !fmt.ok && config.choices.format === 'biome' && attempt < attempts) {
        problems.push(`Lint errors (biome):\n${cap(fmt.output, 2000)}`);
      } else {
        return { status: 'ok', secs, attempt, tests: run.passed, formatted: fmt, dropped };
      }
    }

    lastProblems = problems;
    hooks.log(`Intento ${attempt}: ${problems.map((p) => short(p.split('\n').slice(0, 2).join(' '), 160)).join(' · ')}`);
    if (run) restore(info);
    messages.push({
      role: 'user',
      content: `The ${info.existing ? 'additions do' : 'file does'} not pass yet:\n\n${problems.join('\n\n')}\n\nReply with the ${info.existing ? 'corrected additions' : 'complete corrected file'} in one \`\`\`ts block.`,
    });
  }

  restore(info);
  const draft = saveDraft(cwd, info, lastCode, lastProblems);
  return { status: 'failed', problems: lastProblems, draft };
}

/** Nombres de las pruebas que fallaron, según la salida de Vitest ("FAIL archivo > describe > nombre") o Jest ("● describe › nombre"). */
export function failedTestNames(output) {
  const names = new Set();
  for (const m of output.matchAll(/^\s*FAIL\s+\S+\s+>\s+(.+)$/gm)) names.add(m[1].split(' > ').at(-1).trim());
  for (const m of output.matchAll(/^\s*●\s+(.+)$/gm)) names.add(m[1].split(' › ').at(-1).trim());
  return [...names];
}

/** Primera línea útil del error de una prueba (p. ej. "AssertionError: expected [Function] to throw an error"). */
function reasonFor(output, name) {
  const lines = output.split('\n');
  const start = lines.findIndex((l) => /FAIL|●/.test(l) && l.includes(name));
  const reason = lines.slice(start + 1).find((l) => /Error|expected/i.test(l));
  return reason ? short(reason, 160) : '';
}

/** Quita los it()/test() con esos nombres. Nunca quita pruebas que ya estaban en el archivo original. */
export function removeTests(project, info, code, names) {
  const sf = project.createSourceFile(`${info.testFile}.prune.ts`, code, { overwrite: true });
  const original = info.existing ?? '';
  let removed = 0;
  const calls = sf.getDescendantsOfKind(SyntaxKind.CallExpression).filter((call) => /^(it|test)$/.test(call.getExpression().getText()));
  for (const call of calls.reverse()) {
    if (call.wasForgotten()) continue;
    const first = call.getArguments()[0];
    if (!first || !(Node.isStringLiteral(first) || Node.isNoSubstitutionTemplateLiteral(first))) continue;
    const name = first.getLiteralText();
    if (!names.includes(name) || original.includes(name)) continue;
    const statement = call.getFirstAncestorByKind(SyntaxKind.ExpressionStatement);
    if (!statement) continue;
    statement.remove();
    removed++;
  }
  const text = sf.getFullText();
  project.removeSourceFile(sf);
  return removed === names.length ? text : null;
}

/** "vi.Mock<…>" no existe como tipo: los tipos se importan de vitest (Mock, MockedFunction, MockInstance). */
export function fixVitestTypeNamespace(code) {
  const map = { Mock: 'Mock', MockedFunction: 'MockedFunction', Mocked: 'Mocked', SpyInstance: 'MockInstance', MockInstance: 'MockInstance' };
  const used = new Set();
  const fixed = code.replace(/\bvi\.(Mock|MockedFunction|Mocked|SpyInstance|MockInstance)\b(?=\s*[<;,)>\]=|]|\s*$)/gm, (_, name) => {
    used.add(map[name]);
    return map[name];
  });
  if (!used.size) return code;
  const missing = [...used].filter((n) => !new RegExp(`import[^;]*\\b${n}\\b[^;]*from\\s*['"]vitest['"]`).test(fixed));
  return missing.length ? `import type { ${missing.join(', ')} } from "vitest";\n${fixed}` : fixed;
}

/** Quita del import de vitest los nombres que la prueba no usa (biome lo marca y no lo corrige solo). */
function dropUnusedFrameworkImports(code) {
  return code.replace(/import\s*\{([^}]*)\}\s*from\s*(['"])vitest\2;?/, (whole, names, q) => {
    const body = code.replace(whole, '');
    const kept = names.split(',').map((n) => n.trim()).filter((n) => n && new RegExp(`\\b${n.replace(/^type\s+/, '')}\\b`).test(body));
    return kept.length ? `import { ${kept.join(', ')} } from ${q}vitest${q};` : '';
  });
}

function restore(info) {
  if (info.existing) fs.writeFileSync(info.testFile, info.existing);
  else if (fs.existsSync(info.testFile)) fs.rmSync(info.testFile);
}

/** El borrador va en .txt para que ni tsc ni el runner lo levanten. */
function saveDraft(cwd, info, code, problems) {
  if (!code) return null;
  const dir = path.join(cwd, '.hexgen', 'borradores');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${path.basename(info.testFile)}.txt`);
  fs.writeFileSync(file, `${code}\n/* Problemas del último intento:\n${problems.join('\n\n').replace(/\*\//g, '* /')}\n*/\n`);
  return file;
}

/** Sin IA: escribe el esqueleto (dobles + it.todo por comportamiento) si compila. */
export function writeSkeleton(project, info) {
  const errors = typeErrors(project, info.testFile, info.skeleton);
  fs.writeFileSync(info.testFile, info.skeleton);
  return { errors };
}
