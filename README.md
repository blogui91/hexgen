# hexgen

CLI interactivo para generar **pantallas y casos de uso con arquitectura hexagonal** en Next.js (App Router).

Le dices "quiero la pantalla *Configuración*", te pregunta qué casos de uso necesita, **reutiliza los que ya existen en cualquier feature** (importándolos por su API pública), crea los que faltan con todas sus capas y conecta todo. Opcionalmente, una **IA local (Ollama)** propone el plan y tú lo confirmas.

> La IA propone, el generador escribe. La IA nunca toca archivos: solo devuelve un plan JSON que tú revisas. A la IA solo se le envían **nombres y firmas** (`GetCurrentUserUseCase.execute(): Promise<User>`), nunca el código.

## Instalación en tu proyecto

```bash
# opción A: copia la carpeta hexgen dentro del repo (p. ej. tools/hexgen) y:
npm i -D ./tools/hexgen

# opción B: desde esta carpeta, enlázalo globalmente
cd hexgen && npm install && npm link
```

Agrega un script en el `package.json` de tu proyecto si quieres: `"gen": "hexgen"` → `npm run gen`.

## Comandos

| Comando | Qué hace |
|---|---|
| `hexgen` | Menú interactivo |
| `hexgen init` | Detecta rutas y alias, fija las opciones predeterminadas y configura la IA local → `hexgen.config.json` |
| `hexgen screen [Nombre]` | Nueva pantalla: reutiliza o crea casos de uso, genera la vista y la ruta en `app/` |
| `hexgen usecase` | Solo casos de uso (sin pantalla) |
| `hexgen list` | Casos de uso por feature, su firma y si están conectados en la composición |
| `hexgen check` | Valida fronteras entre capas y features (sale con código 1 si hay violaciones: úsalo en CI) |

Banderas: `--plan plan.json` (no interactivo), `--dry-run` (no escribe), `--yes` (no pide confirmación), `--no-ai`, `--cwd <carpeta>`.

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

En modo `factories`, para conectar un caso de uso nuevo hexgen **reutiliza las expresiones que tu proyecto ya usa** para cada puerto en sus fábricas (por ejemplo `links()` o `new TerramodaCoreOnboardingRepository()`). Solo si no encuentra ninguna crea `new Adaptador()` con un adaptador que no pida argumentos. Si un caso de uso ya tiene fábrica, la usa tal cual. Si esa fábrica pide parámetros, avisa y no la llama.

### Server Actions vs React Query

- **Server Actions**: `x-screen.tsx` es un Server Component que llama a los casos de uso *query* en el servidor. Cada caso de uso *command* tiene un formulario (`useActionState`) y una acción en `actions.ts` que valida con zod y hace `revalidatePath`.
- **React Query**: `x-screen.tsx` es Client Component con `useQuery`/`useMutation` en `hooks.ts`. Se generan route handlers en `app/api/<feature>/<caso-de-uso>/route.ts` (GET para queries, POST para commands). Si tu layout no tiene `QueryClientProvider`, se crea `shared/presentation/providers/query.provider.tsx` y la página se envuelve con él.

La validación con zod detecta tu versión: zod 3 usa `required_error`/`invalid_type_error` y zod 4 usa `error`. En ambos casos los mensajes salen en español.

## Qué genera (ejemplo: pantalla "Configuración" en el feature `settings`)

Con la convención `kebab` y las carpetas predeterminadas:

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

## IA local (Ollama)

1. Ten Ollama corriendo (`ollama serve`) con algún modelo descargado.
2. `hexgen init` → activa la IA y elige el modelo de la lista.
3. En `hexgen screen` describe la pantalla en español. La IA propone qué reutilizar y qué crear, con una razón para cada cosa. Tú marcas o desmarcas y puedes **ajustar** cada propuesta antes de generarla.

Red de seguridad sobre lo que devuelva el modelo: se descartan ids inexistentes, y si propone crear algo que ya existe (incluso con nombre parecido, p. ej. `LogoutUser` cuando ya existe `Logout`), lo convierte en reutilización.

Probado con `qwen2.5-coder:7b` (~1 min por propuesta en esta máquina). Los modelos pequeños se equivocan a veces: por eso siempre confirmas tú.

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

`hexgen.config.json` (lo crea `hexgen init`):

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
  "ai": { "enabled": true, "host": "http://localhost:11434", "model": "qwen2.5-coder:7b", "timeoutMs": 180000 }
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

## Limitaciones conocidas

- Los tipos de los campos que entiende el generador son `string`, `number` y `boolean`. Si reutilizas un caso de uso con entradas más complejas, se genera con un cast y un aviso para que lo ajustes.
- El cuerpo de los adaptadores es un punto de partida (HTTP genérico contra `API_BASE_URL`, o en memoria): revisa endpoints y mapeos.
- Si `container.ts` no sigue el patrón `export const xContainer = { ... }`, hexgen no podrá editarlo.
- En modo `factories`, una fábrica cuenta como tal si es una función exportada que termina en `return new XUseCase(...)`. `composition.client.ts` se ignora: arma servicios del navegador, no casos de uso de servidor.
- Las fábricas que reciben parámetros (como `createResolveSessionUseCase(getJar)`) no se reutilizan automáticamente.
- Los dobles de prueba que no sean clases ni objetos tipados con el puerto (por ejemplo, un `as unknown as Puerto` dentro de cada prueba) no se completan solos: tsc te los señalará.
