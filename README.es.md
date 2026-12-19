# herdr-artifact-pane

[English](README.md) | **Español**

Plugin sin dependencias para [Herdr](https://github.com/herdr-dev/herdr) que detecta automáticamente artefactos Markdown (`.md`) generados por agentes (planes, walkthroughs, notas) y los muestra en un panel dividido (`split`) a la derecha con recarga en vivo, renderizado ANSI e historial navegable por sesión.

- **ID del plugin:** `local.artifact-pane`
- **Requisitos:** Node.js `>= 20.0.0`, CLI de Herdr `>= 0.7.0`
- **Dependencias:** cero dependencias externas (solo módulos nativos de Node.js)
- **Plataformas:** `linux`, `macos`, `windows`

## Cómo funciona

El plugin escucha los eventos `pane.agent_detected`, `pane.agent_status_changed`, `pane.closed` y `tab.closed` mediante `src/hook.mjs`. Cuando detecta un artefacto nuevo o actualizado dentro de la ventana de frescura configurada, abre (o reutiliza) un panel visor `viewer` (`src/viewer.mjs`) dividido a la derecha sin robar el foco (`--no-focus`), mantiene sincronizado el archivo en tiempo real (`[LIVE]`) y conserva un historial navegable (`[HIST]`).

### Visor independiente por sesión

Cada sesión activa de agente —tanto en distintas pestañas como en múltiples paneles dentro de la misma pestaña— obtiene su propio panel visor dividido a la derecha, un historial aislado y escaneo acotado de artefactos:

- **Escaneo acotado:** las sesiones de Antigravity (`agy`) acotan automáticamente el escaneo a su propia carpeta `~/.gemini/antigravity-cli/brain/<session_id>/`, evitando interferencias entre sesiones.
- **Directorios globales planos:** los agentes que comparten un directorio global plano (como Claude Code en `~/.claude/plans/`) siguen manteniendo paneles visores e historiales independientes por sesión.

## Instalación

> **Nota:** Este plugin requiere el **CLI `herdr` (`>= 0.7.0`)** en tu `PATH` (no `herdr-core` / `hc`, que no incluye el subcomando `plugin`).

### Desde GitHub Release

```bash
herdr plugin install SnakeZ115/herdr-artifact-pane --ref v0.1.0
```

### Enlace local (desarrollo)

```bash
git clone https://github.com/SnakeZ115/herdr-artifact-pane.git
herdr plugin link /ruta/absoluta/a/herdr-artifact-pane
```

En Windows PowerShell:

```powershell
git clone https://github.com/SnakeZ115/herdr-artifact-pane.git
herdr plugin link C:\ruta\a\herdr-artifact-pane
```

## Instalación con un Agente de IA (Guía Automatizada)

Si eres un agente de programación (Antigravity, Claude Code, Codex, etc.) instalando este plugin para un usuario, sigue estos pasos exactos:

### 1. Verificar prerrequisitos

Confirma que Node.js `>= 20.0.0` y el CLI `herdr >= 0.7.0` están disponibles:

```bash
node -v
herdr --version
```

- Si `herdr` no existe o `herdr --version` responde `hc ...` (`herdr-core`), detente e informa al usuario que debe instalar el CLI `herdr` (`>= 0.7.0`) y agregarlo al `PATH`.

### 2. Instalar o enlazar el plugin

**Opción A — Instalar un release publicado (recomendado para usuarios finales):**

```bash
herdr plugin install SnakeZ115/herdr-artifact-pane --ref v0.1.0
```

**Opción B — Clonar y enlazar localmente (recomendado para desarrollo o commits aún sin release):**

```bash
git clone https://github.com/SnakeZ115/herdr-artifact-pane.git
herdr plugin link /ruta/absoluta/a/herdr-artifact-pane
```

*(Verificación opcional en un repo clonado: ejecuta `node --test tests/*.test.mjs` y confirma que todas las pruebas pasen.)*

### 3. Verificar registro

```bash
herdr plugin list
```

La salida debe incluir `local.artifact-pane (Artifact Pane) enabled` y mostrar la ruta `config:`.

Si hay un servidor de Herdr activo, verifica también la acción registrada:

```bash
herdr plugin action list --plugin local.artifact-pane
```

> Si `herdr plugin action list` responde `server_not_running`, el plugin ya quedó enlazado correctamente: el usuario solo necesita abrir `herdr` primero.

### 4. Personalizar rutas vigiladas (opcional)

En el primer arranque se crea `config.json` dentro de la carpeta `config:` mostrada por `herdr plugin list`. Para vigilar carpetas Markdown adicionales, edita `config.json` agregando entradas en `relativePatterns` o `globalPatterns` sin eliminar los valores por defecto.

### Referencia rápida de resolución de problemas

| Síntoma | Causa | Solución |
| --- | --- | --- |
| `unrecognized subcommand 'plugin'` | Se invocó `herdr-core` (`hc`) en lugar del CLI `herdr` | Instalar y usar el CLI `herdr` (`>= 0.7.0`) |
| `server_not_running` en `plugin action list` | No hay una sesión de Herdr ejecutándose todavía | Iniciar `herdr` en una terminal y volver a comprobar |
| Los `.md` viejos no abren el visor solos | El primer escaneo hace un baseline silencioso para evitar ruido | Crear/modificar un artefacto o invocar `open-latest` |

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
| `[` / `←` / `p` | Ir al artefacto anterior (más antiguo en el historial de la sesión). |
| `]` / `→` / `n` | Ir al artefacto siguiente (más reciente en el historial de la sesión). |
| `0` / `g` | Saltar al artefacto más reciente (`[LIVE]`). |
| `h` | Abrir o cerrar el historial de la sesión actual (`↑`/`↓` o `k`/`j` para elegir, `Enter` para abrir, `Esc`/`h` para cerrar). |
| `↑` / `↓` / `j` / `k` / `PgUp` / `PgDn` / `Home` / `End` | Desplazarse por el documento Markdown actual. |
| `r` | Recargar el estado y forzar un reescaneo inmediato de artefactos. |
| `q` / `Ctrl+C` | Cerrar el visor restaurando el terminal. |

> La barra superior muestra una insignia compacta de la sesión activa (por ejemplo, `[agy:db7789e7]`). Cuando estás revisando un elemento antiguo del historial (`[HIST]`) y aparece un artefacto nuevo, la barra muestra un aviso para volver al último con `0` o `g`.

### Acción manual `open-latest`

El plugin registra la acción `open-latest` (*Open latest artifact*), disponible en los contextos `workspace` y `pane` (ejecuta `node src/hook.mjs --open-latest`). Permite reescanear las rutas vigiladas y abrir el visor en un panel dividido o enfocar el panel visor si ya está abierto para la sesión actual:

```bash
herdr plugin action invoke open-latest --plugin local.artifact-pane
```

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
