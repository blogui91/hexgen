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
| `hexgen list` | Casos de uso por feature, su firma y si están conectados en el container |
| `hexgen check` | Valida fronteras entre capas y features (sale con código 1 si hay violaciones: úsalo en CI) |

Banderas: `--plan plan.json` (no interactivo), `--dry-run` (no escribe), `--yes` (no pide confirmación), `--no-ai`, `--cwd <carpeta>`.

## Opciones configurables

Todas se fijan en `hexgen init` y se pueden cambiar **para una pantalla concreta** eligiendo "Personalizar" al correr `hexgen screen`.

| Opción | Valores | Predeterminado |
|---|---|---|
| `dataLayer` | `server-actions` · `react-query` | `server-actions` |
| `validation` | `zod` · `none` (parser manual) | `zod` |
| `adapter` (el que usa el container) | `http` · `in-memory` | `http` |
| `inMemoryAdapter` (generar también uno en memoria) | `true` · `false` | `true` |
| `tests` | `vitest` · `jest` · `none` | `vitest` (o `jest` si es lo que usa el proyecto) |
| `styling` | `tailwind` · `none` | `tailwind` si está instalado |
| `format` | `prettier` · `none` | `prettier` si está instalado |

Para agregar una opción nueva, añádela al arreglo `CHOICES` en `src/config.mjs` y aparecerá sola en `init` y en `screen`.

### Server Actions vs React Query

- **Server Actions**: `XScreen.tsx` es un Server Component que llama a los casos de uso *query* en el servidor. Cada caso de uso *command* tiene un formulario (`useActionState`) y una acción en `actions.ts` que valida con zod y hace `revalidatePath`.
- **React Query**: `XScreen.tsx` es Client Component con `useQuery`/`useMutation` en `hooks.ts`. Se generan route handlers en `app/api/<feature>/<caso-de-uso>/route.ts` (GET para queries, POST para commands). Si tu layout no tiene `QueryClientProvider`, se crea `shared/presentation/providers/QueryProvider.tsx` y la página se envuelve con él.

## Qué genera (ejemplo: pantalla "Configuración" en el feature `settings`)

```
src/app/(dashboard)/configuracion/
  page.tsx  loading.tsx  error.tsx
src/features/settings/
  domain/entities/UserSettings.ts
  domain/repositories/UserSettingsRepository.ts      ← puerto (interfaz) + tipos Params
  application/use-cases/GetUserSettingsUseCase.ts    (+ .test.ts)
  application/use-cases/UpdateUserSettingsUseCase.ts (+ .test.ts)
  infrastructure/repositories/HttpUserSettingsRepository.ts
  infrastructure/repositories/InMemoryUserSettingsRepository.ts
  presentation/screens/configuracion/
    ConfiguracionScreen.tsx  actions.ts  action-state.ts  UpdateUserSettingsForm.tsx
  container.ts   ← composition root: conecta puertos con adaptadores
  index.ts       ← API pública: lo único que otros features pueden importar
```

Lo que hace por ti (y por qué):

- **Inversión de dependencias (la D de SOLID)**: el caso de uso depende de la *interfaz* `UserSettingsRepository`; el container decide qué adaptador usar.
- **Segregación de interfaces (la I)**: cada caso de uso agrega solo el método que necesita al puerto.
- **Sustitución de Liskov (la L)**: el adaptador HTTP y el de memoria cumplen el mismo contrato; las pruebas usan dobles del puerto.
- **Reutiliza sin acoplar**: si eliges `users/GetCurrentUserUseCase`, la pantalla importa `usersContainer` desde `@/features/users` (API pública), nunca desde rutas internas. Si ese caso de uso existía pero **no estaba conectado** en su container, hexgen lo conecta buscando un adaptador que implemente sus puertos.
- **Agrega a lo existente**: si el puerto ya existe, agrega el método nuevo a la interfaz **y a todas las clases que la implementan**.
- **Nunca sobrescribe**: si un archivo existe, no se toca (se muestra como "ya existe"). Los únicos archivos que modifica son puertos, adaptadores, `container.ts` e `index.ts`, y solo para *agregar*.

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
  "layout": {
    "entities": "domain/entities", "repositories": "domain/repositories",
    "useCases": "application/use-cases", "adapters": "infrastructure/repositories",
    "screens": "presentation/screens", "container": "container.ts", "publicApi": "index.ts"
  },
  "useCaseSuffix": "UseCase",
  "choices": { "dataLayer": "server-actions", "validation": "zod", "...": "..." },
  "ai": { "enabled": true, "host": "http://localhost:11434", "model": "qwen2.5-coder:7b", "timeoutMs": 180000 }
}
```

`featuresDir` se detecta solo (`src/features`, `src/feature`, `features`, `src/modules`), igual que el alias desde `tsconfig.json`.

## Reglas que valida `hexgen check`

| Capa | Puede importar de |
|---|---|
| domain | domain |
| application | domain, application |
| infrastructure | domain, infrastructure |
| presentation | domain, application, presentation, container/index del feature |
| `app/` | API pública o `presentation` de los features |
| otro feature | solo su `index.ts` (API pública) |

## Limitaciones conocidas

- Los tipos de los campos que entiende el generador son `string`, `number` y `boolean`. Si reutilizas un caso de uso con entradas más complejas, se genera con un cast y un aviso para que lo ajustes.
- El cuerpo de los adaptadores es un punto de partida (HTTP genérico contra `API_BASE_URL`, o en memoria): revisa endpoints y mapeos.
- Si `container.ts` no sigue el patrón `export const xContainer = { ... }`, hexgen no podrá editarlo.
