# herdr-artifact-pane

Plugin para [Herdr](https://github.com/herdr-dev/herdr) que detecta automáticamente artefactos Markdown (`.md`) generados por agentes (planes, walkthroughs, notas) y los muestra en un panel dividido (`split`) a la derecha con recarga en vivo e historial navegable.

- **ID del plugin:** `local.artifact-pane`
- **Requisitos:** Node.js `>= 20.0.0`, Herdr `>= 0.7.0`
- **Dependencias:** cero dependencias externas (solo módulos nativos de Node.js)
- **Plataformas:** `linux`, `macos`, `windows`

## Cómo funciona

El plugin escucha los eventos `pane.agent_detected`, `pane.agent_status_changed`, `pane.closed` y `tab.closed` mediante `src/hook.mjs`. Cuando detecta un artefacto nuevo o actualizado dentro de la ventana de frescura configurada, abre (o reutiliza) un panel visor `viewer` (`src/viewer.mjs`) dividido a la derecha para esa sesión, mantiene sincronizado el archivo en tiempo real (`[LIVE]`) y conserva un historial navegable (`[HIST]`).

### Visor independiente por sesión

Cada sesión activa de agente —tanto en distintas pestañas como en múltiples paneles dentro de la misma pestaña— obtiene su propio panel visor dividido a la derecha, un historial aislado y escaneo acotado de artefactos:

- **Escaneo acotado:** las sesiones de Antigravity (`agy`) acotan automáticamente el escaneo a su propia carpeta `~/.gemini/antigravity-cli/brain/<session_id>/`.
- **Directorios globales planos:** los agentes que comparten un directorio global plano (como Claude Code en `~/.claude/plans/`) siguen manteniendo paneles visores e historiales independientes por sesión.

## Instalación

### Desde GitHub Release

```bash
herdr plugin install SnakeZ115/herdr-artifact-pane --ref v0.1.0
```

### Enlace local (desarrollo)

En Linux / macOS (o con `herdr` en el `PATH`):

```bash
herdr plugin link /ruta/a/herdr-artifact-pane
```

En Windows cuando usas la app de escritorio (`herdr-app`), enlaza usando el binario `herdr-core.exe`:

```powershell
herdr-core.exe plugin link C:\ruta\a\herdr-artifact-pane
```

## Configuración

En el primer arranque el plugin crea automáticamente `config.json` dentro de `HERDR_PLUGIN_CONFIG_DIR` (o en `~/.config/herdr-artifact-pane/config.json` si la variable no está definida). Si faltan claves, se completan con sus valores por defecto.

| Clave | Tipo | Valor por defecto | Descripción |
| --- | --- | --- | --- |
| `relativePatterns` | `string[]` | `["plans/**/*.md", "artifacts/**/*.md", ".plans/**/*.md", ".artifacts/**/*.md", "docs/plans/**/*.md", "*plan*.md", "walkthrough.md"]` | Patrones glob relativos a cada workspace/worktree vigilado. |
| `globalPatterns` | `string[]` | `["~/.gemini/antigravity-cli/brain/**/implementation_plan.md", "~/.gemini/antigravity-cli/brain/**/walkthrough.md", "~/.claude/plans/**/*.md"]` | Patrones glob globales (soporta `~` para el directorio de usuario). |
| `excludeDirs` | `string[]` | `["node_modules", ".git", "dist", "target", ".worktrees"]` | Directorios ignorados durante el escaneo recursivo. |
| `maxHistory` | `number` | `50` | Cantidad máxima de artefactos retenidos en el historial (entero `> 0`). |
| `freshnessWindowMs` | `number` | `15000` | Ventana de tiempo en milisegundos para considerar un artefacto recién modificado (`>= 0`). |
| `pollIntervalMs` | `number` | `2000` | Intervalo de sondeo en milisegundos del visor TUI para detectar nuevos artefactos (mínimo `250`). |
| `maxScanDepth` | `number` | `6` | Profundidad máxima de directorios al escanear patrones relativos (entero `> 0`). |

Ejemplo de `HERDR_PLUGIN_CONFIG_DIR/config.json`:

```json
{
  "relativePatterns": [
    "plans/**/*.md",
    "artifacts/**/*.md",
    ".plans/**/*.md",
    ".artifacts/**/*.md",
    "docs/plans/**/*.md",
    "*plan*.md",
    "walkthrough.md"
  ],
  "globalPatterns": [
    "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
    "~/.gemini/antigravity-cli/brain/**/walkthrough.md",
    "~/.claude/plans/**/*.md"
  ],
  "excludeDirs": ["node_modules", ".git", "dist", "target", ".worktrees"],
  "maxHistory": 50,
  "freshnessWindowMs": 15000,
  "pollIntervalMs": 2000,
  "maxScanDepth": 6
}
```

## Uso del visor TUI y acción manual

### Atajos de teclado

| Teclas | Acción |
| --- | --- |
| `[` / `←` / `p` | Ir al artefacto anterior (más antiguo en el historial). |
| `]` / `→` / `n` | Ir al artefacto siguiente (más reciente en el historial). |
| `0` / `g` | Saltar al artefacto más reciente (`[LIVE]`). |
| `h` | Abrir o cerrar el historial de la sesión actual (`↑`/`↓` o `k`/`j` para elegir, `Enter` para abrir, `Esc`/`h` para cerrar). |
| `↑` / `↓` / `j` / `k` / `PgUp` / `PgDn` / `Home` / `End` | Desplazarse por el documento Markdown actual. |
| `r` | Recargar el estado y forzar un reescaneo inmediato de artefactos. |
| `q` / `Ctrl+C` | Cerrar el visor restaurando el terminal. |

> La barra superior muestra una insignia compacta de la sesión activa (por ejemplo, `[agy:db7789e7]`). Cuando estás revisando un elemento antiguo del historial (`[HIST]`) y aparece un artefacto nuevo, la barra muestra un aviso para volver al último con `0` o `g`.

### Acción manual `open-latest`

El plugin registra la acción `open-latest` (*Open latest artifact*), disponible en los contextos `workspace` y `pane` (ejecuta `node src/hook.mjs --open-latest`). Permite reescanear las rutas vigiladas y abrir el visor en un panel dividido o enfocar el panel visor si ya está abierto para la sesión actual.

## Pruebas

La suite utiliza el test runner nativo de Node.js (`node:test`):

```bash
npm test
```

O directamente:

```bash
node --test tests/*.test.mjs
```

## Versionamiento automático y releases

El workflow [`.github/workflows/release.yml`](.github/workflows/release.yml) automatiza el versionamiento SemVer y la publicación de GitHub Releases en cada `push` a `main` (o manualmente mediante `workflow_dispatch` eligiendo `auto`, `patch`, `minor` o `major`):

1. Evita bucles ignorando commits cuyo asunto comience por `chore(release):` o contenga `[skip ci]`.
2. Ejecuta `node --test tests/*.test.mjs` con Node.js 20.
3. Calcula la siguiente versión con `scripts/bump-version.mjs` analizando los commits desde el último tag `v*` según **Conventional Commits**:
   - `<type>!:` o `BREAKING CHANGE` en el cuerpo → `major`
   - `feat:` / `feat(<scope>):` → `minor`
   - Cualquier otro commit (`fix:`, `docs:`, `refactor:`, `chore:`, etc.) → `patch`
   - Si no existe ningún tag `v*` previo en modo `auto`, publica la versión actual declarada en `herdr-plugin.toml`.
4. Actualiza sincronizadamente `herdr-plugin.toml` y `package.json`, crea el commit `chore(release): vX.Y.Z [skip ci]`, empuja el tag anotado `vX.Y.Z` y publica la GitHub Release con notas autogeneradas.

> **Nota sobre Branch Protection:** Por defecto el workflow usa `GITHUB_TOKEN`. Si activas *Branch Protection* o rulesets en `main` que bloqueen pushes directos del token por defecto, configura el secreto de repositorio `RELEASE_TOKEN` (un Personal Access Token con permiso `contents: write` y autorización para hacer push a `main`).
