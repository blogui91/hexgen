import { spawnSync } from 'node:child_process';

const FORMATTERS = {
  prettier: ['prettier', '--write'],
  biome: ['biome', 'check', '--write'],
};

const stripAnsi = (text) => String(text ?? '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

/**
 * Corre el formateador del proyecto sobre los archivos.
 * Devuelve { ran, ok, missing, output }: ok=false si quedaron errores (biome check también reporta lint).
 */
export function runFormatter(cwd, format, files, { unsafe = false } = {}) {
  const base = FORMATTERS[format];
  // --unsafe (p. ej. quitar imports sin usar) solo en archivos que hexgen acaba de escribir de cero.
  const formatter = base && unsafe && format === 'biome' ? [...base.slice(0, -1), '--unsafe', base.at(-1)] : base;
  if (!formatter || !files.length) return { ran: false, ok: true, missing: false, output: '' };
  const shell = process.platform === 'win32';
  // Con shell (Windows) las rutas van entre comillas: rutas como app/(private)/... rompen cmd.exe
  const args = files.map((f) => (shell ? `"${f}"` : f));
  const r = run(cwd, ['--no-install', ...formatter, ...args], { env: { ...process.env, NO_COLOR: '1' } });
  const output = stripAnsi(`${r.stdout ?? ''}\n${r.stderr ?? ''}`).trim();
  const missing = Boolean(r.error) || /not found|could not determine executable|ENOENT|no se reconoce/i.test(output);
  return { ran: !missing, ok: !missing && r.status === 0, missing, output, name: formatter[0], command: formatter.slice(0, -1).join(' ') };
}

/** npx con los argumentos ya citados. En Windows va por shell como un solo comando (Node 24 avisa si se le pasan args sueltos). */
export function run(cwd, args, options = {}) {
  const shell = process.platform === 'win32';
  return shell
    ? spawnSync(['npx', ...args].join(' '), { cwd, shell, encoding: 'utf8', ...options })
    : spawnSync('npx', args, { cwd, encoding: 'utf8', ...options });
}

export { stripAnsi };
