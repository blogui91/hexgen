import path from 'node:path';
import fs from 'node:fs';
import { createProject, toPosix } from './scanner.mjs';
import { publicApiFiles } from './config.mjs';

// Qué capa puede depender de cuál (la regla de dependencia de la arquitectura hexagonal).
const ALLOWED = {
  domain: ['domain'],
  application: ['domain', 'application'],
  // application entra porque ahí pueden vivir los puertos (application/ports) que el adaptador implementa;
  // lo que no puede es llamar a un caso de uso (se revisa aparte).
  infrastructure: ['domain', 'application', 'infrastructure'],
  presentation: ['domain', 'application', 'presentation', 'root'],
  root: ['domain', 'application', 'infrastructure', 'presentation', 'root'], // container.ts / index.ts
};

/**
 * Revisa:
 *  1. Que ningún feature importe archivos internos de otro feature (solo su API pública).
 *  2. Que las capas respeten la regla de dependencia (domain no conoce a nadie, etc.).
 *  3. Que app/ solo use la API pública o la capa presentation de los features.
 */
export function checkBoundaries(cwd, config) {
  const project = createProject(cwd, config);
  const appDir = toPosix(path.join(cwd, config.paths.appDir));
  if (fs.existsSync(appDir)) project.addSourceFilesAtPaths([`${appDir}/**/*.ts`, `${appDir}/**/*.tsx`]);
  const featuresRoot = toPosix(path.join(cwd, config.paths.featuresDir)) + '/';
  // client.ts y server.ts son las entradas públicas habituales en Next (separan código de cliente y servidor)
  const publicApi = [...publicApiFiles(config.layout), 'index.ts', 'client.ts', 'server.ts'].map((f) => f.replace(/\.tsx?$/, ''));
  const useCasesDir = config.layout.useCases.replace(/\/$/, '') + '/';

  const locate = (file) => {
    const f = toPosix(file);
    if (!f.startsWith(featuresRoot)) return null;
    const [feature, second, ...rest] = f.slice(featuresRoot.length).split('/');
    const layer = rest.length === 0 && second ? 'root' : second;
    return {
      feature,
      layer,
      isPublicApi: rest.length === 0 && publicApi.includes(second?.replace(/\.tsx?$/, '')),
      isUseCase: [second, ...rest].join('/').startsWith(useCasesDir),
    };
  };

  const violations = [];
  for (const sf of project.getSourceFiles()) {
    const from = locate(sf.getFilePath());
    const inApp = toPosix(sf.getFilePath()).startsWith(appDir + '/');
    if (!from && !inApp) continue;
    if (/\.test\.tsx?$/.test(sf.getFilePath())) continue;

    for (const decl of [...sf.getImportDeclarations(), ...sf.getExportDeclarations()]) {
      const target = decl.getModuleSpecifierSourceFile?.();
      if (!target) continue;
      const to = locate(target.getFilePath());
      if (!to) continue;
      const where = { file: toPosix(path.relative(cwd, sf.getFilePath())), line: decl.getStartLineNumber() };
      const spec = decl.getModuleSpecifierValue?.() ?? '';

      if (inApp) {
        if (!to.isPublicApi && to.layer !== 'presentation') {
          violations.push({ ...where, message: `app/ importa "${spec}" (capa ${to.layer} de ${to.feature}). Usa la API pública o presentation.` });
        }
        continue;
      }
      if (from.feature !== to.feature) {
        if (!to.isPublicApi) {
          violations.push({ ...where, message: `"${from.feature}" importa "${spec}", interno de "${to.feature}". Importa desde su API pública (${config.paths.featuresAlias ?? '..'}/${to.feature}).` });
        }
        continue;
      }
      if (from.layer === 'infrastructure' && to.isUseCase) {
        violations.push({ ...where, message: `infrastructure no debe llamar a casos de uso ("${spec}"); solo implementa puertos.` });
        continue;
      }
      const allowed = ALLOWED[from.layer];
      if (allowed && !allowed.includes(to.layer)) {
        violations.push({ ...where, message: `${from.layer} no debe depender de ${to.layer} ("${spec}").` });
      }
    }
  }
  return violations;
}
