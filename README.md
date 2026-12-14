# hexgen

CLI interactivo para trabajar con **arquitectura hexagonal (puertos y adaptadores)** en proyectos Next.js (App Router) con TypeScript:

- **Genera** pantallas y casos de uso con todas sus capas, reutilizando lo que ya existe.
- **Valida** que ninguna capa ni feature importe lo que no debe (`hexgen check`, listo para CI).
- **Escribe pruebas unitarias** de archivos que ya existen con una **IA local** (Ollama), y solo deja las que compilan y pasan.

> La IA propone, el generador escribe. Todo corre en tu máquina: hexgen solo habla con un Ollama local y se niega a mandar código a otro servidor salvo que lo actives a propósito.

## Contenido

- [Requisitos](#requisitos)
- [Instalación](#instalación)
- [Inicio rápido](#inicio-rápido)
- [Comandos](#comandos)
- [Qué genera](#qué-genera)
- [Opciones configurables](#opciones-configurables)
- [IA local (Ollama)](#ia-local-ollama)
- [Pruebas unitarias con IA local (`hexgen test`)](#pruebas-unitarias-con-ia-local-hexgen-test)
- [Modo no interactivo (`--plan`)](#modo-no-interactivo---plan)
- [Adaptarlo a tu estructura](#adaptarlo-a-tu-estructura)
- [Reglas que valida `hexgen check`](#reglas-que-valida-hexgen-check)
- [Limitaciones conocidas](#limitaciones-conocidas)
- [Desarrollo](#desarrollo)
- [Licencia](#licencia)

## Requisitos

| Qué | Para qué |
|---|---|
| Node.js **18.17 o superior** | Siempre |
| Un proyecto TypeScript con `tsconfig.json` y features en `src/features` (o similar) | Siempre: hexgen lee el código con el compilador de TypeScript ([ts-morph](https://ts-morph.com)) |
| Next.js con App Router | `hexgen screen` (genera páginas y rutas) |
| Vitest (o Jest) | Pruebas generadas y `hexgen test` |
| [Ollama](https://ollama.com) con al menos un modelo | Opcional: propuestas de la IA y `hexgen test`. Sin Ollama todo lo demás funciona |

## Instalación

Como dependencia de desarrollo de tu proyecto, directo desde GitHub:

```bash
npm i -D github:blogui91/hexgen
npx hexgen --help
```

Agrega un script si quieres: `"gen": "hexgen"` → `npm run gen`.

O clónalo y enlázalo globalmente:

```bash
git clone https://github.com/blogui91/hexgen.git
cd hexgen
npm install
npm link        # ahora "hexgen" está disponible en cualquier carpeta
```

## Inicio rápido

Dentro de tu proyecto Next.js:

```bash
hexgen init                       # detecta rutas, alias, convenciones y configura la IA local
hexgen list                       # qué casos de uso existen y si están conectados
hexgen screen Configuración       # nueva pantalla: reutiliza o crea casos de uso y la conecta
hexgen check                      # valida las fronteras entre capas
hexgen test --missing             # pruebas para los archivos con lógica que no tienen
```

Para ver qué haría sin escribir nada, agrega `--dry-run` a cualquier comando.

## Comandos

| Comando | Qué hace |
|---|---|
| `hexgen` | Menú interactivo |
| `hexgen init` | Detecta rutas y alias, fija las opciones predeterminadas y configura la IA local → `hexgen.config.json` |
| `hexgen screen [Nombre]` | Nueva pantalla: reutiliza o crea casos de uso, genera la vista y la ruta en `app/` |
| `hexgen usecase` | Solo casos de uso (sin pantalla) |
| `hexgen list` | Casos de uso por feature, su firma y si están conectados en la composición |
| `hexgen check` | Valida fronteras entre capas y features (sale con código 1 si hay violaciones: úsalo en CI) |
| `hexgen test [archivo\|Clase]` | Pruebas unitarias de un archivo que ya existe (hecho con hexgen o a mano), con el modelo de pruebas |

Banderas generales:

| Bandera | Efecto |
|---|---|
| `--plan <archivo.json>` | No interactivo: genera a partir de un plan |
| `--dry-run` | Muestra qué haría sin escribir nada |
| `--yes`, `-y` | No pide la confirmación final |
| `--no-ai` | No usa la IA local en esta corrida |
| `--cwd <carpeta>` | Raíz del proyecto (por defecto, la carpeta actual) |
| `--help`, `-h` | Ayuda |

Las banderas propias de `hexgen test` están en [su sección](#pruebas-unitarias-con-ia-local-hexgen-test).

## Qué genera

Ejemplo: pantalla "Configuración" en el feature `settings`, con la convención `kebab` y las carpetas predeterminadas.

```
src/app/(dashboard)/configuracion/
  page.tsx  loading.tsx  error.tsx
src/features/settings/
  domain/user-settings.ts
  application/ports/user-settings.repository.ts            ← puerto (interfaz) + tipos Params
  application/use-cases/get-user-settings.use-case.ts      (+ .test.ts)
  application/use-cases/update-user-settings.use-case.ts   (+ .test.ts)
  infrastructure/http/http-user-settings.repository.ts
  infrastructure/in-memory/in-memory-user-settings.repository.ts
  presentation/screens/configuracion/
    configuracion-screen.tsx  actions.ts  action-state.ts  update-user-settings-form.tsx
  composition.ts ← composition root: createGetUserSettingsUseCase(), createUpdateUserSettingsUseCase()
  server.ts      ← API pública de servidor: lo único que otros features pueden importar
```

Lo que hace por ti (y por qué):

- **Inversión de dependencias (la D de SOLID)**: el caso de uso depende de la *interfaz* `UserSettingsRepository`; la composición decide qué adaptador usar.
- **Segregación de interfaces (la I)**: cada caso de uso agrega solo el método que necesita al puerto.
- **Sustitución de Liskov (la L)**: el adaptador HTTP y el de memoria cumplen el mismo contrato; las pruebas usan dobles del puerto.
- **Reutiliza sin acoplar**: si eliges `users/GetCurrentUserUseCase`, la pantalla importa `createGetCurrentUserUseCase` desde `@/features/users/server` (API pública), nunca desde rutas internas. Si ese caso de uso existía pero **no estaba conectado**, hexgen le crea su fábrica (o su entrada en el container).
- **Agrega a lo existente**: si el puerto ya existe, agrega el método nuevo a la interfaz, **a todas las clases que la implementan** y a los dobles de prueba hechos con objetos (`{ x: vi.fn<Puerto["x"]>() }`), copiando su estilo.
- **Nunca sobrescribe**: si un archivo existe, no se toca (se muestra como "ya existe"). Los únicos archivos que modifica son puertos, adaptadores, dobles de prueba, la composición y la API pública, y solo para *agregar*.

Al terminar corre el formateador del proyecto (Prettier o Biome) sobre los archivos que escribió.

## Opciones configurables

Todas se fijan en `hexgen init` y se pueden cambiar **para una pantalla concreta** eligiendo "Personalizar" al correr `hexgen screen`.

| Opción | Valores | Predeterminado |
|---|---|---|
| `dataLayer` | `server-actions` · `react-query` | `server-actions` |
| `validation` | `zod` · `none` (parser manual) | `zod` |
| `adapter` (el que usa la composición) | `http` · `in-memory` | `http` |
| `inMemoryAdapter` (generar también uno en memoria) | `true` · `false` | `true` |
| `tests` | `vitest` · `jest` · `none` | `vitest` (o `jest` si es lo que usa el proyecto) |
| `styling` | `tailwind` · `none` | `tailwind` si está instalado |
| `format` | `prettier` · `biome` · `none` | el que esté instalado en el proyecto |

Para agregar una opción nueva, añádela al arreglo `CHOICES` en `src/config.mjs` y aparecerá sola en `init` y en `screen`.

### Convención de nombres de archivo (`naming`)

Es de todo el proyecto, no de cada pantalla. Hay dos estilos:

| Qué | `kebab` (predeterminado) | `pascal` |
|---|---|---|
| Entidad | `user-settings.ts` | `UserSettings.ts` |
| Puerto | `user-settings.repository.ts` | `UserSettingsRepository.ts` |
| Adaptador | `http-user-settings.repository.ts` | `HttpUserSettingsRepository.ts` |
| Caso de uso | `update-user-settings.use-case.ts` | `UpdateUserSettingsUseCase.ts` |
| Componente | `update-user-settings-form.tsx` | `UpdateUserSettingsForm.tsx` |

La regla de `kebab` es: **el archivo se llama como lo que exporta, en kebab-case, con el último término separado por un punto** (`AuthRepository` → `auth.repository.ts`). Los componentes y las entidades no llevan punto.

**hexgen sigue el estilo que ya tiene tu proyecto.** Si encuentra archivos `*.use-case.ts` o `*.repository.ts`, usa `kebab`; si encuentra `*UseCase.ts` o `*Repository.ts`, usa `pascal`. Lo mismo hace con las carpetas: si tus puertos están en `domain/repositories`, ahí pone los nuevos. Solo en un proyecto sin features usa los predeterminados. Para fijarlo, elige en `hexgen init` o escribe `"naming"` en `hexgen.config.json`.

### Composition root (`composition`)

También es de todo el proyecto y también se detecta:

| | `factories` (predeterminado) | `container` |
|---|---|---|
| Archivo | `composition.ts` (o `composition.server.ts` si existe) | `container.ts` |
| Forma | `export function createLoginUseCase(): LoginUseCase { return new LoginUseCase(...) }` | `export const authContainer = { login: new LoginUseCase(...) }` |
| Uso en la pantalla | `createLoginUseCase().execute(...)` | `authContainer.login.execute(...)` |
| API pública donde escribe | `server.ts` (con `import 'server-only'`) | `index.ts` |

En modo `factories`, para conectar un caso de uso nuevo hexgen **reutiliza las expresiones que tu proyecto ya usa** para cada puerto en sus fábricas (por ejemplo `sessions()` o `new HttpOrderRepository()`). Solo si no encuentra ninguna crea `new Adaptador()` con un adaptador que no pida argumentos. Si un caso de uso ya tiene fábrica, la usa tal cual. Si esa fábrica pide parámetros, avisa y no la llama.

### Server Actions vs React Query

- **Server Actions**: `x-screen.tsx` es un Server Component que llama a los casos de uso *query* en el servidor. Cada caso de uso *command* tiene un formulario (`useActionState`) y una acción en `actions.ts` que valida con zod y hace `revalidatePath`.
- **React Query**: `x-screen.tsx` es Client Component con `useQuery`/`useMutation` en `hooks.ts`. Se generan route handlers en `app/api/<feature>/<caso-de-uso>/route.ts` (GET para queries, POST para commands). Si tu layout no tiene `QueryClientProvider`, se crea `shared/presentation/providers/query.provider.tsx` y la página se envuelve con él.

La validación con zod detecta tu versión: zod 3 usa `required_error`/`invalid_type_error` y zod 4 usa `error`. En ambos casos los mensajes salen en español.

## IA local (Ollama)

1. Ten Ollama corriendo (`ollama serve`) con algún modelo descargado (`ollama pull gpt-oss:20b`).
2. `hexgen init` → activa la IA y elige los modelos de la lista.
3. En `hexgen screen` describe la pantalla en español. La IA propone qué reutilizar y qué crear, con una razón para cada cosa. Tú marcas o desmarcas y puedes **ajustar** cada propuesta antes de generarla.

La IA nunca toca archivos: solo devuelve un plan JSON que tú revisas. Para planear, a la IA solo se le envían **nombres y firmas** (`GetCurrentUserUseCase.execute(): Promise<User>`), nunca el código.

Red de seguridad sobre lo que devuelva el modelo: se descartan ids inexistentes, y si propone crear algo que ya existe (incluso con nombre parecido, p. ej. `LogoutUser` cuando ya existe `Logout`), lo convierte en reutilización.

Probado con `qwen2.5-coder:7b` (alrededor de 1 min por propuesta en una laptop sin GPU). Los modelos pequeños se equivocan a veces: por eso siempre confirmas tú.

## Pruebas unitarias con IA local (`hexgen test`)

Un archivo con lógica = un archivo de prueba a su lado (`login.use-case.ts` → `login.use-case.test.ts`). No importa si el archivo lo generó hexgen.

```bash
hexgen test Login                         # por nombre de clase (con o sin sufijo UseCase)
hexgen test src/features/auth/infrastructure/http/http-auth.repository.ts
hexgen test --missing                     # todos los archivos con lógica que no tienen prueba
hexgen test                               # elige de la lista (vienen marcados los que no tienen prueba)
hexgen test Login --dry-run               # muestra exactamente lo que se enviaría al modelo
hexgen test --missing --no-ai             # sin IA: dobles listos y un it.todo por comportamiento
```

| Bandera | Efecto |
|---|---|
| `--missing` | Todos los archivos con lógica que aún no tienen prueba |
| `--model <nombre>` | Otro modelo de Ollama solo para esta corrida |
| `--think <false\|low\|medium\|high>` | Razonamiento previo del modelo (`gpt-oss` acepta `low`, `medium` y `high`) |
| `--attempts <n>` | Intentos con los errores de tsc y del runner (3 por defecto) |
| `--no-ai` | Solo el esqueleto: dobles listos y un `it.todo` por comportamiento |
| `--dry-run` | Muestra el prompt que se enviaría y no escribe nada |

### Dos modelos

`ai.model` planea (`hexgen screen` y `hexgen usecase`); `ai.tests.model` solo escribe pruebas. Se eligen en `hexgen init` o con `--model` en una corrida.

Medido en una laptop sin GPU (i7 de 4 núcleos, 32 GB de RAM), con el mismo prompt de un caso de uso real:

| Modelo | Tipo | Velocidad | Resultado |
|---|---|---|---|
| `gpt-oss:20b` (`think: "low"`) | MoE, 4 de 32 expertos | 8 tok/s | **Recomendado.** Usa los ayudantes del proyecto y sigue su estilo; 3-11 min por archivo |
| `qwen2.5-coder:7b` | denso | 4.6 tok/s | Aceptable, con errores de imports que el reintento corrige |
| `lfm2.5:8b` | MoE, ~1B activos | 16.6 tok/s | Rápido, pero mezcla su razonamiento con el código y lo deja inválido |
| `inkling-2-mini` | MoE, 8 de 128 expertos | 3 tok/s | Demasiado lento en CPU; con `think: false` respondió vacío |

En CPU la velocidad de escritura depende sobre todo del ancho de banda de la memoria, así que más núcleos ayudan poco; una GPU cambia los tiempos por completo. Los modelos MoE (mezcla de expertos) rinden mejor porque solo activan una parte de sus parámetros por token. `--missing` puede correr sin supervisión mientras haces otra cosa.

### Cómo se mantiene acotado

Antes de llamar al modelo, hexgen analiza el archivo con TypeScript y arma un prompt corto:

| Tipo de archivo | Cómo se reconoce | Qué se le pide al modelo |
|---|---|---|
| Caso de uso | clase con `execute()` | un doble por cada dependencia del constructor; verificar resultado **y** llamadas |
| Adaptador | clase en `infrastructure/`, o funciones de `infrastructure/` que usan el framework, `fetch` o un SDK | sin red real: `fetch` y variables de entorno simulados; verificar petición y mapeo de la respuesta |
| Módulo | funciones o clases de lógica (dominio, mappers, validadores) | tablas entrada → salida, sin mocks |

Se omiten los archivos que solo tienen tipos, los `.tsx`, `presentation/`, la composición y las APIs públicas (`index.ts`, `server.ts`, `client.ts`).

El prompt lleva solo:

- el archivo;
- las declaraciones que usa (tipos, puertos y funciones cortas; hasta 3 niveles);
- los ayudantes de prueba del feature que mencionan esos tipos (`test-support/`, `fakes`, `mocks`…);
- una prueba vecina como ejemplo de estilo;
- la lista de comportamientos a cubrir (cada `if`, `catch`, `case` y el camino principal, sacados del código).

En los casos de uso también va un esqueleto con los imports y los dobles ya correctos.

### Nada se queda escrito si no pasa

Cada intento pasa por:

1. Reglas propias: sin `any`, sin `@ts-ignore`, sin asignar globales ni `process.env` a mano (se usa `vi.stubGlobal`/`vi.stubEnv`), sin `.only`/`.skip`/`.todo`, cada prueba con al menos un `expect`, sin mockear el archivo que se prueba.
2. TypeScript (con el `tsconfig.json` del proyecto), solo sobre el archivo de prueba.
3. El runner del proyecto (Vitest o Jest), solo con ese archivo.
4. El formateador (con Biome, sus errores de lint también cuentan).

Si algo falla, los errores se le devuelven al modelo (hasta `ai.tests.attempts`, 3 por defecto).

Si el modelo insiste en una aserción que el código contradice (la misma prueba falla dos veces con `AssertionError`, o en el último intento), hexgen quita solo esas pruebas, conserva las que pasan y te las lista como **descartadas**: pueden ser un error del modelo o un bug real del código. Las que fallan por otra razón (un `TypeError` porque la prueba está mal armada) no se descartan: se le devuelven al modelo.

Si al final no pasa, no se toca el proyecto: el último intento queda en `.hexgen/borradores/<archivo>.test.ts.txt` (en `.txt` para que ni tsc ni el runner lo levanten; agrega `.hexgen/` a tu `.gitignore`).

Correcciones automáticas, sin gastar un intento del modelo:

- `vi.Mock` → `Mock` importado de vitest.
- Imports sin usar (con Biome, solo en archivos de prueba nuevos).
- Si el archivo lee `process.env` al cargarse, el prompt pide `vi.resetModules()` + `import()` en cada prueba.
- Un `vi.stubGlobal`/`vi.stubEnv` fuera de `beforeEach` cuando `afterEach` lo deshace se rechaza antes de correr.

**Si el archivo ya tiene pruebas**, el modelo ve el archivo existente y solo devuelve lo que falta; hexgen agrega esos `it()` dentro del `describe` y une los imports sin tocar las pruebas que ya estaban. Si no encuentra nada que falte, no cambia nada.

### Revisa lo que genera

- **Una prueba que pasa no prueba que cubra su rama.** En un proyecto real, una prueba que decía cubrir "la URL de regreso es nula" salía en realidad por el `if` anterior. Si instalas `@vitest/coverage-v8`, revisa la cobertura de los archivos probados.
- Las pruebas que pasan describen lo que el código **hace hoy**, no necesariamente lo que **debería** hacer: léelas antes de hacer commit.

### Privacidad

`hexgen test` sí envía código fuente (a diferencia de `hexgen screen`, que solo envía nombres y firmas). Por eso se niega a correr si `ai.host` no es esta máquina (`localhost`, `127.0.0.1`, `::1`); si tu Ollama vive en otro servidor tuyo, actívalo explícitamente con `"ai": { "allowRemoteHost": true }`. Con `--dry-run` ves el prompt completo antes de enviar nada.

## Modo no interactivo (`--plan`)

Útil para repetir una generación o para que otra herramienta arme el plan:

```json
{
  "feature": "settings",
  "screen": { "name": "Configuración", "route": "/(dashboard)/configuracion" },
  "choices": { "dataLayer": "server-actions" },
  "reuse": ["users/GetCurrentUserUseCase", "auth/LogoutUseCase"],
  "create": [
    {
      "name": "UpdateUserSettings",
      "kind": "command",
      "description": "Actualiza idioma y notificaciones",
      "entity": "UserSettings",
      "entityFields": "id:string, language:string, notifications:boolean",
      "repository": "UserSettingsRepository",
      "method": "update",
      "input": "language:string, notifications:boolean, itemsPerPage?:number",
      "output": "entity"
    }
  ]
}
```

Solo `feature` y `name` son obligatorios: lo demás se deduce del verbo (`Get` → query/`find`, `List` → `findAll` y lista, `Update` → command/`update`, `Delete` → `void`…). Hay ejemplos en [examples/](examples/).

```bash
hexgen screen --plan examples/configuracion.json --dry-run
```

## Adaptarlo a tu estructura

`hexgen.config.json` (lo crea `hexgen init` en la raíz de tu proyecto):

```json
{
  "paths": { "featuresDir": "src/feature", "appDir": "src/app", "sharedDir": "src/shared",
             "featuresAlias": "@/feature", "sharedAlias": "@/shared" },
  "naming": "kebab",
  "layout": {
    "entities": "domain", "repositories": "application/ports",
    "useCases": "application/use-cases", "adapters": "infrastructure/{tech}",
    "screens": "presentation/screens", "container": "composition.ts", "publicApi": "server.ts"
  },
  "useCaseSuffix": "UseCase",
  "choices": { "dataLayer": "server-actions", "validation": "zod", "...": "..." },
  "ai": {
    "enabled": true,
    "host": "http://localhost:11434",
    "model": "qwen2.5-coder:7b",
    "timeoutMs": 180000,
    "allowRemoteHost": false,
    "tests": { "model": "gpt-oss:20b", "think": "low", "numCtx": 16384, "attempts": 3 }
  }
}
```

`featuresDir` se detecta solo (`src/features`, `src/feature`, `features`, `src/modules`), igual que el alias desde `tsconfig.json`, la convención de nombres y las carpetas de `layout`. En `adapters`, `{tech}` se reemplaza por `http` o `in-memory`; si usas una carpeta fija (p. ej. `infrastructure/repositories`), todos los adaptadores van ahí.

## Reglas que valida `hexgen check`

| Capa | Puede importar de |
|---|---|
| domain | domain |
| application | domain, application |
| infrastructure | domain, infrastructure y los puertos de application (nunca un caso de uso) |
| presentation | domain, application, presentation, container/index del feature |
| `app/` | API pública o `presentation` de los features |
| otro feature | solo su API pública: `index.ts`, `client.ts` o `server.ts` |

Infrastructure puede importar de application porque ahí viven los puertos que implementa (`application/ports`). Lo que no puede es llamar a un caso de uso.

En CI:

```yaml
- run: npx hexgen check
```

## Limitaciones conocidas

- Los tipos de los campos que entiende el generador son `string`, `number` y `boolean`. Si reutilizas un caso de uso con entradas más complejas, se genera con un cast y un aviso para que lo ajustes.
- El cuerpo de los adaptadores es un punto de partida (HTTP genérico contra `API_BASE_URL`, o en memoria): revisa endpoints y mapeos.
- Si `container.ts` no sigue el patrón `export const xContainer = { ... }`, hexgen no podrá editarlo.
- En modo `factories`, una fábrica cuenta como tal si es una función exportada que termina en `return new XUseCase(...)`. `composition.client.ts` se ignora: arma servicios del navegador, no casos de uso de servidor.
- Las fábricas que reciben parámetros (como `createResolveSessionUseCase(getJar)`) no se reutilizan automáticamente.
- `hexgen test` todavía no cubre componentes, hooks ni pantallas (`.tsx`, `presentation/`): necesitan Testing Library y otro tipo de prompt.
- `hexgen test` con Jest está implementado pero solo se probó con Vitest.
- Los dobles de prueba que no sean clases ni objetos tipados con el puerto (por ejemplo, un `as unknown as Puerto` dentro de cada prueba) no se completan solos: tsc te los señalará.

## Desarrollo

```bash
git clone https://github.com/blogui91/hexgen.git
cd hexgen
npm install
node bin/hexgen.mjs --help
node bin/hexgen.mjs list --cwd ../mi-proyecto-next   # probarlo contra otro proyecto sin instalarlo
```

Es JavaScript ESM sin paso de compilación. Organización del código:

| Archivo | Responsabilidad |
|---|---|
| `bin/hexgen.mjs` | Punto de entrada del CLI |
| `src/cli.mjs` | Comandos, banderas y flujo interactivo |
| `src/config.mjs` | `hexgen.config.json`, opciones (`CHOICES`) y detección de convenciones del proyecto |
| `src/scanner.mjs` | Lee features, casos de uso y puertos con ts-morph |
| `src/prompts.mjs` | Preguntas interactivas (@clack/prompts) |
| `src/plan.mjs` | Normaliza un plan (del usuario, de `--plan` o de la IA) |
| `src/generator.mjs` | Escribe y edita archivos: capas, composición, API pública |
| `src/templates/` | Plantillas de dominio, aplicación, infraestructura y presentación |
| `src/naming.mjs` | Convenciones de nombres (`kebab`/`pascal`) |
| `src/check.mjs` | Reglas de `hexgen check` |
| `src/ai.mjs` | Cliente de Ollama (lista de modelos, chat en streaming) |
| `src/testgen.mjs` | `hexgen test`: análisis, prompt, validación y reintentos |
| `src/format.mjs` | Ejecuta Prettier o Biome sobre los archivos escritos |

Antes de abrir un PR, prueba el cambio con `--dry-run` en un proyecto real y corre `node --check` sobre los archivos que tocaste.

## Licencia

[MIT](LICENSE) © 2026 Cesar Santana
