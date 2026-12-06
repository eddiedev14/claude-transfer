# claude-transfer — Especificación v1

> Documento fuente de verdad para implementar `claude-transfer`. Si algo del código contradice este documento, gana este documento (o se actualiza primero el documento con aprobación del usuario).

## 1. Resumen

`claude-transfer` es una CLI con interfaz TUI (estilo asistente, tipo Houston de Astro) que **replica el entorno de Claude Code de una máquina origen en la máquina donde se ejecuta (destino)**, a través de la red local por SSH + rsync.

Caso de uso que la originó: una laptop de trabajo (Linux Mint) tiene Claude Code "completo" (skills, plugins, CLAUDE.md, configuración, repos con memoria y sesiones). Un PC de torre (Zorin OS) está desactualizado. Desde la torre se ejecuta `claude-transfer`, que se conecta a la laptop y trae lo seleccionado. Así se puede hacer `claude --resume` en la torre y continuar una sesión iniciada en la laptop.

El repositorio será **público en GitHub**. Por eso la herramienta es genérica y **no asume usuario, `$HOME`, rutas ni hostnames**: todo sale de la configuración o de lo que detecta en cada equipo.

### 1.1 Objetivos v1

1. Sincronizar **Skills**.
2. Sincronizar **Plugins** de Claude Code.
3. Sincronizar **CLAUDE.md y configuración** (incluidos servidores MCP de usuario sin secretos).
4. Sincronizar **Codebases** con sus **sesiones** y **memoria** de Claude Code, de modo que `claude --resume` funcione en el destino.
5. **Estado/Diff**: mostrar qué tan desactualizado está el destino, sin escribir nada.
6. **Asistente de primera vez** (`init`): configurar la conexión SSH y el origen.

### 1.2 Fuera de alcance v1 (no implementar)

- Sincronización bidireccional o resolución de conflictos tipo merge de contenido.
- Copiar credenciales o identidad de cuenta: `~/.claude/.credentials.json`, y `oauthAccount`, `userID`, `machineID` y cualquier token de `~/.claude.json`.
- Skills sincronizadas por claude.ai (`~/.claude/skills/synced/`).
- Entradas de proyecto en `~/.claude.json` (trust, `allowedTools`, MCP de proyecto). Consecuencia aceptada: Claude mostrará el diálogo de confianza la primera vez que abras cada repo en el destino.
- `~/.claude/history.jsonl`, `file-history/`, `todos/`, `session-env/`, `shell-snapshots/`, `cache/`, `telemetry/`, `statsig/`, `sessions/`, `backups/`, `paste-cache/`, `plugins/plugin-directory-cache*`.
- Feature "Doctor", "Sincronizar todo" y "Deshacer". Los **backups sí se generan** (ver §6.3); solo no hay comando para restaurarlos.
- Actualizar la versión de Claude Code (solo se avisa si difiere).
- Transporte USB, Syncthing, Samba o NFS.
- Interfaz gráfica de escritorio o web.

## 2. Decisiones de diseño (cerradas)

| Tema | Decisión |
|---|---|
| Dirección | Un solo sentido: **origen → máquina local**. La herramienta siempre corre en el destino y "jala" del origen configurado. Invertir la dirección = instalarla en el otro equipo y apuntar al primero. |
| Transporte | SSH + rsync por LAN (Wi‑Fi o cable). |
| Instalación | Solo en el destino. En el origen no se instala nada propio (modelo *agentless*). |
| Requisitos del origen | `openssh-server` activo, `rsync`, `git`, `python3` (≥ 3.8). Todos vienen o se instalan con apt en Mint, Ubuntu o Debian. |
| UI | TUI en **español** con mascota propia **Ferry** + modo CLI no interactivo. |
| Stack | Node ≥ 20 + TypeScript + `@clack/prompts`, compilado con `tsup` e instalado con `npm install -g .`. |
| Semántica de escritura | **Merge seguro**: agrega o actualiza desde el origen y **nunca borra** lo que solo existe en el destino. Todo archivo sobrescrito se respalda antes. Siempre hay vista previa (*dry-run*) antes de confirmar, salvo `--yes`. |
| Claude abierto en el destino | Si hay procesos de Claude Code corriendo en el destino, **se bloquea toda escritura** hasta que se cierren. Estado/Diff sí funciona. |
| Descubrimiento del origen | Asistente de primera vez: `hostname.local` (mDNS) o IP. Se guarda en la config. No se escanea la red. |
| Codebases candidatos | **Solo proyectos que Claude Code conoce en el origen y que tienen git inicializado.** |
| Ubicación en el destino | Ferry sugiere la **misma ruta** del origen (con `$HOME` traducido) y el usuario puede elegir otra. Si cambia, se **reescriben rutas** en sesiones y memoria. |
| Copia de codebases | rsync del árbol de trabajo completo (incluye `.git`, cambios sin commitear y `.env` con aviso), con **lista de exclusiones fija y configurable**. No se usa `.gitignore`. |
| Divergencia | Si el repo en el destino tiene trabajo que el origen no tiene, se marca ⚠️ y **se salta**. Se puede forzar con confirmación explícita + backup. |
| Dependencias | Tras copiar repos, Ferry **ofrece reinstalar dependencias** según los lockfiles detectados. |
| Skills | Copiar archivos con rsync **conservando symlinks**, incluido `~/.agents/` (CLI `skills` de terceros y su lockfile). Excluir `synced/`. |
| Plugins | **Reinstalar vía CLI de `claude`** (`plugin marketplace add`, `plugin install`, `enable`/`disable`). Los marketplaces de ruta local se copian por rsync. |
| MCP | Solo servidores de **scope usuario**, **sin secretos** (valores de `env` y `headers` vaciados). Se escriben con `claude mcp add-json -s user`. |
| Licencia / docs | MIT. `README.md` en español + `README.en.md` en inglés. |

## 3. Hechos verificados sobre el almacenamiento de Claude Code

Verificado en Claude Code 2.1.337 (instalador nativo) sobre Linux. **El formato es interno y puede cambiar entre versiones.** El código debe ser tolerante: ignorar claves desconocidas, no fallar por campos ausentes y avisar si las versiones de origen y destino difieren.

### 3.1 Ubicaciones

| Ruta | Contenido | ¿Se sincroniza? |
|---|---|---|
| `~/.claude/CLAUDE.md` | Instrucciones globales del usuario | Sí (Config) |
| `~/.claude/settings.json` | `model`, `theme`, `permissions`, `hooks`, `statusLine`, `env`, `enabledPlugins`… | Sí (Config, merge). `enabledPlugins` lo gestiona Plugins. |
| `~/.claude/settings.local.json` | Overrides locales de la máquina | **No** |
| `~/.claude/keybindings.json` | Atajos | Sí (Config) |
| `~/.claude/agents/`, `commands/`, `output-styles/` | Subagentes, slash commands y estilos | Sí (Config) |
| `~/.claude/skills/<nombre>/SKILL.md` (+ `scripts/`, `references/`, `assets/`, `agents/`) | Skills de usuario. Pueden ser **symlinks relativos** a `~/.agents/skills/<nombre>` | Sí (Skills) |
| `~/.claude/skills/synced/<org>_<user>/` | Skills sincronizadas por claude.ai | **No** |
| `~/.agents/skills/`, `~/.agents/.skill-lock.json` | Contenido real gestionado por el CLI `skills` de terceros. El lock (v3) se indexa por nombre de skill con `source`, `sourceType`, `sourceUrl`, `commit`, `skillPath`, `skillFolderHash`… | Sí (Skills), solo entradas seleccionadas |
| `~/.claude/plugins/known_marketplaces.json` | `{ "<mkt>": { "source": {"source":"github","repo":"owner/repo"}, "installLocation": "<ruta absoluta>", "lastUpdated": "<ISO>" } }` | Se lee (Plugins) |
| `~/.claude/plugins/installed_plugins.json`, `~/.claude/plugins/cache/` | Plugins instalados. Esquema verificado en 2.1.337 (ver §3.5) | Se lee (Plugins) |
| `~/.claude/plugins/marketplaces/<mkt>/` | Copia del marketplace (no es clon git) | No directamente; la recrea el CLI |
| `~/.claude.json` (permisos 600) | Estado global: `projects` (clave = **ruta absoluta**), `mcpServers` (scope usuario), `oauthAccount`, `userID`, `machineID`, cachés… | Solo se **leen** `projects` (claves) y `mcpServers` (redactados). Nunca se copia el archivo. |
| `~/.claude/projects/<dir-codificado>/` | Datos por proyecto: `<sessionId>.jsonl`, `<sessionId>/subagents/agent-*.jsonl` + `.meta.json`, `<sessionId>/tool-results/*.txt`, `memory/` (`MEMORY.md` + archivos `.md` con frontmatter) | Sí (Codebases): sesiones + subagentes + tool-results + memoria |
| `~/.claude/.credentials.json` | Credenciales OAuth | **Nunca** |

### 3.2 Codificación del directorio de proyecto

`~/.claude/projects/` nombra cada carpeta reemplazando **cada carácter fuera de `[A-Za-z0-9-]` por `-`**. Ejemplo: `/home/u/Repos/7° Semestre/app` → `-home-u-Repos-7--Semestre-app`. La transformación tiene pérdida: no se puede invertir.

Reglas de implementación:
- **En el origen nunca se decodifica el nombre.** La ruta real de un proyecto se obtiene leyendo el campo `cwd` de las primeras líneas de sus `.jsonl`.
- **En el destino**, antes de calcular el nombre, se busca si ya existe una carpeta en `~/.claude/projects/` cuyos `.jsonl` tengan `cwd` igual a la ruta destino. Si existe, se usa. Si no, se aplica la regla de codificación.
- Si la ruta codificada supera 200 caracteres, se avisa: Claude Code podría truncarla con un hash. Ver riesgo R2.

### 3.3 Rutas absolutas dentro de las sesiones (`.jsonl`)

Cada línea es un objeto JSON. Contienen rutas absolutas, entre otros:
- `cwd`
- `message.content[].input.*` (entradas de herramientas: `file_path`, `command`…)
- `message.content[].content` y `message.content[].text`
- `toolUseResult.*`
- `wireToolInputs.*`
- `serverClassifierContext.context.{live_cwd, git_state.cwd, git_state.root}`
- `attachment.*`
- `snapshot.trackedFileBackups` (**las claves del objeto son rutas**)
- `backup.realParentDir`, `trackingPath`
- `rendered[].content`, `shape.system[].text`

Las rutas aparecen como valores, como claves de objeto y **embebidas dentro de texto** (comandos, prompts del sistema). La reescritura (§7.4.4) debe cubrir los tres casos.

### 3.4 CLI de Claude Code (no interactivo)

- **Siempre** invocar `claude` con stdin cerrado (`</dev/null` o `stdio: ['ignore', …]`) y con timeout. Sin eso, `claude` puede abrir una sesión interactiva o de LLM en lugar de ejecutar el subcomando.
- Subcomandos usados:
  - `claude --version`
  - `claude plugin list --json`
  - `claude plugin marketplace list|add <source> [--json]`
  - `claude plugin install <plugin>@<mkt> -s user [--json] [--accept-command <sha256>]` (sin `-y`: ver §7.3)
  - `claude plugin marketplace list --json`
  - `claude plugin enable|disable <plugin>@<mkt> -s user [--json]`
  - `claude mcp list`, `claude mcp get <name>`
  - `claude mcp add-json -s user <name> -` (JSON por stdin)
- `claude` puede no estar en el `PATH` de una sesión SSH no interactiva. **En el origen no se invoca `claude`**: todo se obtiene leyendo archivos con el script de inventario (§5.2). En el destino se resuelve con `which claude` y, como alternativa, `~/.local/bin/claude`.

### 3.5 Plugins (verificado en Claude Code 2.1.337)

- `installed_plugins.json`: `{ "version": 2, "plugins": { "<plugin>@<mkt>": [ { "scope", "installPath", "version", "installedAt", "lastUpdated", "gitCommitSha" } ] } }`. Cada plugin es un **arreglo** con una entrada por scope. Solo se consideran las de `scope: "user"`.
- `settings.json` → `enabledPlugins`: `{ "<plugin>@<mkt>": true|false }`.
- `known_marketplaces.json`: `{ "<mkt>": { "source": { "source": "github", "repo": "owner/repo" }, "installLocation", "lastUpdated" } }`. Solo se verificó `source: "github"`.
- `claude plugin marketplace list --json`: arreglo **plano** `[ { "name", "source", "repo", "installLocation" } ]`, distinto del formato anidado de arriba.
- `claude plugin list --json`: incluye plugins `@builtin` (versión `"unknown"`) y de `scope: "managed"`; ambos se ignoran. Algunos plugins traen `hasUserConfig: true`: esa configuración de usuario no se transfiere.
- Flags: `install` acepta `-s/--scope`, `--json`, `-y/--yes` y `--accept-command <sha256>`; `enable|disable` aceptan `-s` y `--json`; `marketplace add` acepta `--json`, `--scope` y `--claudeai`.

## 4. Experiencia de usuario

### 4.1 Comandos

```
claude-transfer                         # TUI: menú principal con Ferry
claude-transfer init                    # asistente de primera vez
claude-transfer status [--json]         # Estado/Diff (solo lectura)
claude-transfer sync skills  [opciones]
claude-transfer sync plugins [opciones]
claude-transfer sync config  [opciones]
claude-transfer sync repos   [opciones] [--repo <ruta-origen>[=<ruta-destino>]]...
claude-transfer --help | --version

Opciones comunes de sync:
  --yes, -y          no preguntar; aplicar la selección por defecto (todo lo pendiente)
  --dry-run          mostrar el plan y salir sin escribir
  --only a,b,c       limitar a esos elementos (nombres de skill/plugin/archivo/repo)
  --force            incluir elementos divergentes (con backup)
  --source <alias>   usar otro origen definido en la config
  --no-deps          (repos) no ofrecer reinstalar dependencias
```

- Códigos de salida: `0` ok, `1` error, `2` abortado por el usuario, `3` bloqueado (Claude abierto en el destino o no hay config), `4` conexión SSH fallida.
- En modo no interactivo (sin TTY o con `--yes`), Ferry no anima. Se imprimen líneas de progreso simples.

### 4.2 Flujo TUI

1. **Saludo de Ferry**: mascota ASCII + frase aleatoria.
2. Si no hay config → lanza `init`.
3. Conexión al origen con spinner. Se usa SSH multiplexado (§5.1).
4. Inventario remoto (§5.2) con spinner.
5. **Menú principal** (`select`):
   - 📊 Estado / Diff
   - 🧠 Sincronizar Skills
   - 🔌 Sincronizar Plugins
   - ⚙️ Sincronizar CLAUDE.md y configuración
   - 📦 Sincronizar Codebases
   - 🔧 Reconfigurar conexión (`init`)
   - 👋 Salir
6. Cada feature sigue el mismo patrón:
   1. Selección con `multiselect`. Por defecto quedan marcados los elementos *nuevos* o *desactualizados* y no los *iguales*.
   2. Plan / dry-run: tabla con *agregar / actualizar / saltar (motivo)*.
   3. Confirmación.
   4. Ejecución con progreso.
   5. Resumen final + frase de Ferry.
7. Al volver al menú se puede encadenar otra feature sin reconectar.

### 4.3 Ferry (mascota)

- Personaje **propio**. No copiar el arte ni las frases de Houston de Astro, solo el espíritu: amable, breve, con humor ligero.
- Temática: un ferry o barquito que lleva cosas "de una orilla a otra".
- Arte ASCII de 3 a 5 líneas, con al menos 2 estados: normal y celebrando. Ancho máximo de 40 columnas.
- Las frases viven en `src/ui/strings.ts` (español neutro).
- Se desactiva con `ui.mascot: false` en la config o con `NO_COLOR` / sin TTY.

### 4.4 Textos

- Toda cadena visible al usuario está en **español neutro** y centralizada en `src/ui/strings.ts`.
- Identificadores, comentarios y commits en inglés.

## 5. Arquitectura

### 5.1 Transporte

- Interfaz `Transport` con dos implementaciones:
  - `SshTransport`: producción.
  - `LocalTransport`: ejecuta contra un `$HOME` falso local y se usa en tests.
- Operaciones de la interfaz:
  - `exec(cmd, {stdin?, timeoutMs})`
  - `runPython(script, args)`
  - `rsyncPull(remotePaths, localDest, opts)`
- SSH siempre con:
  - `-o BatchMode=yes`, salvo durante `init`.
  - `-o ControlMaster=auto -o ControlPath=<cacheDir>/cm-%C -o ControlPersist=120`, para reutilizar una sola conexión.
  - `-o ConnectTimeout=8`.
  - Puerto, usuario e identidad según la config.
- rsync usa `-e "ssh <mismas opciones>"`.
- Comandos externos con `execa` (o `child_process.spawn`) **siempre con array de argumentos**, nunca con concatenación de strings en una shell local. Las rutas remotas que pasen por la shell remota se citan con una función `shellQuote` testeada (espacios, `°`, comillas).

### 5.2 Inventario remoto (`src/remote/inventory.py`)

Un script Python autocontenido, sin dependencias, embebido en el bundle como string. Se ejecuta con `ssh <host> python3 - <args>` enviando el script por stdin. Devuelve **un solo JSON** por stdout:

```jsonc
{
  "schema": 1,
  "home": "/home/<user>",
  "claudeVersion": "2.1.337 | null",      // lee ~/.local/share/claude/versions o el binario si existe; null si no
  "skills": [ { "name", "kind": "dir|symlink", "linkTarget", "resolvedPath", "hash", "lock": {…entrada de .skill-lock.json o null} } ],
  "plugins": { "marketplaces": {…known_marketplaces.json…}, "installed": {…installed_plugins.json crudo…}, "enabled": {…settings.json.enabledPlugins…} },
  "config": { "files": [ { "path": "~/.claude/CLAUDE.md", "hash", "size", "mtime" } ], "settings": {…settings.json completo…}, "hookScripts": ["~/.claude/hooks/x.sh", …] },
  "mcpServers": { "<name>": {…definición REDACTADA…} },
  "projects": [ {
      "path": "/home/<user>/…",           // desde cwd de los .jsonl y claves de ~/.claude.json.projects
      "encodedDir": "-home-…",
      "exists": true, "isGit": true,
      "git": { "branch", "head", "dirty": true, "ahead": 0, "behind": 0, "hasRemote": true },
      "sessions": [ { "id", "bytes", "mtime", "lines" } ],
      "hasMemory": true, "memoryFiles": 6,
      "sizeBytes": 123, "sizeBytesExcluded": 456   // con y sin exclusiones (du --exclude); puede ser lazy
  } ]
}
```

Reglas del script:
- **Nunca** emite valores de `oauthAccount`, `userID`, `machineID`, tokens ni contenido de `.credentials.json`.
- De `~/.claude.json` solo lee las claves de `projects` y `mcpServers`.
- La **redacción de MCP** ocurre en el origen, antes de salir por la red:
  - Todos los valores de `env` y `headers` se reemplazan por `""`.
  - En `args`, cualquier valor que siga a un flag que contenga `key|token|secret|password|auth` (sin distinguir mayúsculas) se reemplaza por `""`.
  - En `url`, los query params con esos nombres se vacían.
  - Se agrega `"_redacted": ["env.FOO", "headers.Authorization", …]`.
- **Proyectos candidatos**: la unión de las claves de `~/.claude.json.projects` y los `cwd` de `~/.claude/projects/*/*.jsonl`, filtrada a rutas que existen y tienen `.git` (directorio o archivo, para soportar worktrees). Proyectos sin git se omiten.
- **Hash de skills/config**: sha256 sobre (ruta relativa + contenido) de los archivos ordenados. Los symlinks se hashean por su destino textual.
- Debe correr en < 5 s con ~50 proyectos. Los tamaños (`du`) se calculan solo si se pide `--sizes`. El TUI los pide en segundo plano al entrar a Codebases.

El destino calcula su propio inventario con el **mismo script** (vía `LocalTransport`) para comparar.

### 5.3 Estructura de código sugerida

```
src/
  cli.ts                 # parseo de args (node:util parseArgs), despacho
  config.ts              # carga/valida config (zod), rutas XDG
  transport/{types,ssh,local}.ts
  remote/inventory.py    # se embebe con tsup (loader text)
  core/
    inventory.ts         # ejecuta inventory.py en origen y destino, tipa el resultado
    diff.ts              # compara inventarios → estados por elemento
    backup.ts            # sesión de backup, rsync --backup-dir, manifest, retención
    lock.ts              # detección de Claude abierto en el destino
    paths.ts             # encodeProjectDir, translateHome, shellQuote
    jsonl-rewrite.ts     # reescritura de rutas en sesiones
    settings-merge.ts    # merge profundo de settings.json
    git-state.ts         # estado y divergencia de repos
    state.ts             # ~/.local/state/claude-transfer/state.json
    deps.ts              # detección y reinstalación de dependencias
    claude-cli.ts        # wrapper seguro del CLI claude (stdin cerrado, timeout, --json)
  features/{status,skills,plugins,config,repos,init}.ts
  ui/{ferry,strings,theme,table}.ts
tests/ (vitest) + tests/fixtures/<home-falso>/
```

Dependencias permitidas: `@clack/prompts`, `picocolors`, `execa`, `zod`. Dev: `typescript`, `tsup`, `vitest`, `@types/node`. Cualquier otra dependencia necesita justificación en el PR.

### 5.4 Archivos de la herramienta (XDG, respetando las variables de entorno)

| Ruta | Uso |
|---|---|
| `~/.config/claude-transfer/config.json` | Config del usuario |
| `~/.local/share/claude-transfer/backups/<ISO-timestamp>/` | Backups (permisos 700) |
| `~/.local/state/claude-transfer/state.json` | Estado de la última sincronización por repo |
| `~/.cache/claude-transfer/` | Sockets de ControlMaster y temporales |

Config (validada con zod; valores por defecto entre paréntesis):

```jsonc
{
  "version": 1,
  "defaultSource": "laptop",
  "sources": {
    "laptop": { "host": "mi-laptop.local", "user": "<usuario>", "port": 22, "identityFile": "~/.ssh/id_ed25519" }
  },
  "repos": {
    "excludes": ["node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".next", ".turbo", ".cache", "target", ".git/index.lock"]
  },
  "backups": { "retention": 10 },
  "ui": { "mascot": true }
}
```

## 6. Reglas transversales

### 6.1 Bloqueo por Claude abierto (`lock.ts`)

- Antes de cualquier escritura, se buscan procesos de Claude Code del usuario actual en el destino:
  - Fuente 1: `~/.claude/sessions/<pid>.json` con PID vivo.
  - Fuente 2: `pgrep -u $USER -f` sobre el binario de claude.
- Se **excluyen los procesos ancestros** del propio `claude-transfer` (el usuario podría lanzarlo desde la terminal integrada de Claude Code). En ese caso se muestra una advertencia, pero no se bloquea.
- Si hay otros procesos de Claude Code vivos, se muestran los PID y el cwd, se pide cerrarlos y se ofrece "Reintentar" o "Cancelar". En modo no interactivo se sale con código 3.
- Estado/Diff no se bloquea.

### 6.2 Dry-run obligatorio

Toda feature construye primero un **plan** (lista de acciones tipadas: `add | update | skip(reason) | divergent`), lo muestra y solo lo ejecuta tras la confirmación. `--dry-run` imprime el plan y termina. Para rsync, el plan se obtiene con `rsync -n --itemize-changes`.

### 6.3 Backups

- Cada ejecución que escribe abre una "sesión de backup" `backups/<timestamp>/`.
- Antes de sobrescribir o modificar un archivo del destino, se copia ahí conservando la ruta absoluta (p. ej. `backups/<ts>/home/u/.claude/settings.json`).
- Con rsync se usa `--backup --backup-dir=<sesión>/<ruta-equivalente>`.
- `manifest.json` por sesión: comando, origen, fecha, lista de archivos respaldados.
- Retención: se conservan las últimas N sesiones (config) y se borran las más viejas.
- El resumen final muestra la ruta del backup.

### 6.4 Nunca

- Nunca `rsync --delete` ni borrar archivos del destino. La única excepción son los backups viejos por retención.
- Nunca copiar `.credentials.json` ni escribir `~/.claude.json` a mano. Los cambios en `~/.claude.json` solo se hacen vía `claude mcp add-json`.
- Nunca hardcodear usuario, `$HOME`, hostnames ni rutas personales.
- Nunca imprimir secretos en logs o en la UI.
- Nunca invocar `claude` con stdin abierto o sin timeout.

### 6.5 Traducción de `$HOME`

Si el `home` del origen difiere del destino, toda ruta del origen que empiece por `srcHome/` se traduce a `dstHome/`. Esto aplica a rutas destino sugeridas, symlinks absolutos, `installLocation` de marketplaces locales y scripts de hooks referenciados en `settings.json`. La función `translateHome` se testea con casos borde: prefijo parcial `/home/ed` vs `/home/eddie` y rutas con espacios.

## 7. Features

### 7.1 Estado / Diff (`status`)

Solo lectura. Compara el inventario del origen con el del destino y muestra una tabla por categoría:

- **Skills**: `nueva`, `desactualizada` (hash distinto), `igual`, `solo en destino`.
- **Plugins**: marketplace faltante; plugin no instalado; plugin con versión distinta, si la versión está disponible; habilitado/deshabilitado distinto.
- **Config**: por archivo `nuevo | distinto | igual`. Para `settings.json`, lista las claves de primer nivel que difieren. Para MCP, servidores faltantes.
- **Codebases**: `no existe en destino`, `actualizado`, `desactualizado` (HEAD o archivos distintos), `⚠️ divergente`, más sesiones faltantes y archivos de memoria distintos.
- Aviso si `claudeVersion` difiere entre origen y destino.
- `--json` emite la misma información estructurada.

### 7.2 Skills (`sync skills`)

1. Se listan las skills del origen, excluyendo `synced/`, con su estado (§7.1).
2. Para cada skill seleccionada:
   - **Directorio real** → `rsync -a` de `~/.claude/skills/<n>/` al mismo lugar.
   - **Symlink relativo** dentro de `$HOME` (p. ej. `../../.agents/skills/<n>`) → se copia el symlink tal cual (`rsync -a` conserva enlaces) **y** el directorio objetivo resuelto.
   - **Symlink absoluto** dentro de `srcHome` → se recrea apuntando a la ruta traducida (§6.5) y se copia el objetivo.
   - **Symlink a fuera de `$HOME`** → se avisa y se copia el contenido como directorio real.
3. `~/.agents/.skill-lock.json`: merge por nombre de skill. Las entradas seleccionadas del origen reemplazan a las del destino y se conservan las demás claves del destino (`dismissed`, `lastSelectedAgents`, otras skills). Se respalda antes.
4. Resultado esperado: tras sincronizar, `claude` en el destino lista las skills (verificación manual documentada en el README).

### 7.3 Plugins (`sync plugins`)

1. Se leen del inventario `known_marketplaces.json`, `installed_plugins.json` y `enabledPlugins` del origen. El esquema está verificado (§3.5). El parser sigue siendo tolerante: si el formato de `installed_plugins.json` no se reconoce, se aborta con aviso y no se adivina qué instalar.
2. Solo se consideran **plugins de scope usuario**. Los `@builtin` se ignoran.
3. Plan:
   1. Marketplaces faltantes en el destino (comparados contra `claude plugin marketplace list --json` del destino).
   2. Plugins faltantes.
   3. Estado de habilitación distinto.
4. Ejecución, en orden:
   1. **Marketplaces**:
      - Si `source` es github, git o url → `claude plugin marketplace add <owner/repo|url>`.
      - Si es una ruta local → rsync del directorio a la ruta traducida y luego `marketplace add <ruta>`.
      - Si es un marketplace de organización sincronizado por claude.ai → se salta con la nota "lo trae tu cuenta".
   2. **Instalación**: `claude plugin install <p>@<mkt> -s user --json`, sin `-y`.
      - Si el marketplace declara un comando que exige aceptación, el CLI rechaza la instalación e informa `shownCommand.sha256`. Se muestra al usuario el comando y su sha256 y se pide confirmación explícita; solo entonces se reintenta con `--accept-command <sha256>`, que vale únicamente para ese comando. En `--yes` se omite ese plugin, salvo que se use `--force` (que acepta con el mismo `--accept-command`). Nunca se pasa `-y`.
      - Los plugins ya instalados con otra versión no se actualizan: se informan como `skip`.
   3. **Habilitación**: `claude plugin enable|disable … -s user` para que coincida con `enabledPlugins` del origen.
5. Cada comando con timeout de 120 s. Los errores por plugin no abortan el resto y se reportan en el resumen.

### 7.4 CLAUDE.md y configuración (`sync config`)

Elementos seleccionables:

1. **`~/.claude/CLAUDE.md`**: copia con backup. Si el destino difiere, la vista previa muestra un diff unificado. Se puede abrir con `$PAGER`.
2. **`~/.claude/settings.json`**: **merge profundo, gana el origen** (`settings-merge.ts`):
   - Objetos: merge recursivo.
   - Arrays en `permissions.allow|deny|ask` y `additionalDirectories`: unión sin duplicados.
   - Otros arrays y escalares: gana el origen.
   - **Se excluye `enabledPlugins`**, que lo gestiona Plugins.
   - Las rutas con `srcHome` se traducen (§6.5).
   - Se valida que el resultado sea JSON válido antes de escribirlo, de forma atómica (tmp + rename).
3. **Scripts referenciados**: se escanean las cadenas `command` de `hooks.*` y `statusLine`. Toda ruta absoluta o con `~` / `$HOME` que apunte dentro de `srcHome` y exista en el origen se copia (traducida). Las rutas fuera de `$HOME` solo generan un aviso.
4. **`~/.claude/keybindings.json`**: copia con backup.
5. **`~/.claude/agents/`, `commands/`, `output-styles/`**: rsync merge (sin `--delete`) con backup.
6. **MCP de usuario (sin secretos)**:
   - Para cada servidor del inventario (ya redactado) que **no exista** en el destino (`claude mcp get <name>`), se ejecuta `claude mcp add-json -s user <name> -` con el JSON por stdin.
   - Los servidores que ya existen en el destino **no se tocan**, porque podrían tener secretos reales. Se reportan como `skip(existe)`. Con `--force` se respalda la definición actual y se reemplaza.
   - El resumen final lista, por servidor, los campos que el usuario debe completar (`_redacted`) y cómo hacerlo (`claude mcp remove/add-json` o editar).

`settings.local.json` no se toca nunca.

### 7.5 Codebases (`sync repos`)

#### 7.5.1 Selección

- Se lista `inventory.projects` del origen (solo git). Columnas:
  - nombre de carpeta
  - ruta en el origen
  - rama
  - ● si tiene cambios sin commitear
  - tamaño sin exclusiones
  - número de sesiones
  - 🧠 si tiene memoria
  - estado en el destino (§7.1)
- `multiselect` con búsqueda por nombre si hay más de 15 elementos.

#### 7.5.2 Ruta destino

- Para cada repo seleccionado, Ferry pregunta "¿Dónde lo dejo?" con `text`, prellenado con `translateHome(rutaOrigen)`.
- Validaciones:
  - la ruta es absoluta;
  - el padre se puede crear;
  - si ya existe y **no** es el mismo repo (sin commits en común: se compara el primer commit con `git rev-list --max-parents=0 HEAD`), se pide otra ruta;
  - si la ruta ya está asignada a otro repo en esta ejecución, se pide otra.
- En CLI: `--repo <origen>=<destino>`. Sin `=destino`, se usa la sugerida.
- Si destino ≠ `translateHome(origen)`, se marca "**con reubicación**" (requiere reescritura, §7.5.5).

#### 7.5.3 Divergencia (`git-state.ts`)

Un repo existente en el destino es **divergente** si se cumple cualquiera de estas condiciones:

- **Hay registro en `state.json`** de la última sincronización de ese par (origen, destino), y el `HEAD` o el hash de cambios locales del destino (`sha256(git status --porcelain=v1 -z + git diff-index -p --binary --no-ext-diff --no-textconv HEAD)`) difiere del registrado. Es decir, alguien trabajó en el destino.
- **No hay registro**, y ocurre alguna de estas cosas:
  - el `HEAD` del destino no es ancestro ni igual al `HEAD` del origen (se verifica en el origen con `git merge-base --is-ancestor`; si el commit no existe allá, es divergente);
  - el destino tiene cambios sin commitear.

Notas sobre el hash:

- Se usa `git diff-index` y no `git diff`: este último reescribe `.git/index` aunque se pase `--no-optional-locks` cuando el índice tiene datos de stat obsoletos (por ejemplo, justo después de copiar el repo con rsync). Eso modificaría el repo del origen y del destino al solo leerlos. `diff-index -p` genera el mismo parche y no escribe. Todos los comandos git de lectura llevan `--no-optional-locks`.
- Límite conocido: los archivos **sin trackear** solo aparecen en el hash por su nombre (`git status`), no por su contenido. Editar uno en el destino tras una sincronización no se detecta como trabajo propio. No hay pérdida de datos, porque todo archivo sobrescrito se respalda.

Los divergentes se saltan por defecto (⚠️ en el plan). Con `--force` o confirmación explícita en la TUI, se procede con backup completo de los archivos que cambien.

Avisos adicionales:

- Si alguna sesión del repo en el origen se modificó hace menos de 2 minutos: "posible sesión activa en la laptop; lo copiado puede quedar incompleto".
- Si se va a copiar `.env*`: "se copiarán archivos de entorno con secretos".

#### 7.5.4 Copia del código

```
rsync -a --info=progress2 --partial \
      --exclude=<cada exclusión de config> \
      --backup --backup-dir=<sesión-backup>/<ruta-destino> \
      <host>:<origen>/ <destino>/
```

- Sin `--delete`. Consecuencia documentada: los archivos borrados en el origen permanecen en el destino. Estado/Diff los marca como "solo en destino".
- Se respetan permisos y symlinks.

#### 7.5.5 Sesiones y memoria

1. `rsync -a` de `srcHome/.claude/projects/<encOrigen>/` a un **staging** local (`~/.cache/claude-transfer/staging/<id>/`), excluyendo nada dentro del proyecto. Se copian `*.jsonl`, `<sessionId>/subagents/`, `<sessionId>/tool-results/` y `memory/`.
2. Se determina `encDestino` (§3.2).
3. **Si no hay reubicación ni diferencia de `$HOME`**: rsync del staging a `~/.claude/projects/<encDestino>/` con las reglas de merge de sesiones (paso 5).
4. **Si hay reubicación o `$HOME` distinto**: antes de mover, se reescribe cada `.jsonl` y `.meta.json` del staging con `jsonl-rewrite.ts`:
   - Mapeos, aplicados en este orden (del más específico al más general), sin reprocesar texto ya reemplazado:
     1. `rutaOrigen` → `rutaDestino`
     2. `srcHome/.claude/projects/<encOrigen>` → `dstHome/.claude/projects/<encDestino>`
     3. `srcHome` → `dstHome`
   - Coincidencia por **frontera de ruta**: el prefijo debe ir seguido de `/`, fin de cadena o un carácter que no sea de nombre de archivo. Así `/home/u/app` no reescribe `/home/u/app2`.
   - Se aplica a **valores string**, a **claves de objeto** y a **rutas embebidas en texto**. Se recorre el JSON parseado; no se hace replace sobre la línea cruda, para no romper el escape JSON.
   - Las líneas que no parsean se copian sin cambios y se cuentan en un aviso.
   - Los archivos `.md` de `memory/` y los `tool-results/*.txt` se reescriben como texto plano con los mismos mapeos.
   - Se preservan el orden de líneas y el formato (una línea JSON por evento, `\n` final).
5. **Merge de sesiones** por archivo `<sessionId>.jsonl`:
   - Si no existe en el destino → se copia.
   - Si existe y es **prefijo** del archivo del origen (comparado tras reescribir), es decir, el origen continuó la sesión → se reemplaza con backup.
   - Si existe y tiene líneas que el origen no tiene (se continuó en el destino) → ⚠️ divergente: se salta salvo `--force` (con backup).
   - Si es idéntico → `skip`.
6. **Memoria**: merge por archivo. Los nuevos se copian. Los distintos: gana el origen, con backup. Los que solo existen en el destino se conservan.
7. Se escribe atómicamente (tmp + rename) y se limpia el staging.
8. Se actualiza `state.json` para el par (origen, destino) con: `HEAD` y hash de cambios del destino tras la copia, fecha y versión de Claude.

#### 7.5.6 Dependencias (al final, si no hay `--no-deps`)

- Se detectan lockfiles en la raíz de cada repo copiado:

  | Lockfile | Comando |
  |---|---|
  | `package-lock.json` | `npm ci` |
  | `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` |
  | `yarn.lock` | `yarn install --frozen-lockfile` / `yarn install --immutable` según versión |
  | `bun.lock` / `bun.lockb` | `bun install` |
  | `uv.lock` | `uv sync` |
  | `poetry.lock` | `poetry install` |
  | `requirements.txt` sin `uv.lock` | solo se informa; no se crea venv automáticamente |

- Ferry ofrece un `multiselect` "¿Reinstalo dependencias en…?" con los repos y el comando que correrá. Solo aparecen los gestores disponibles en el destino (`which`); para los demás se muestra "instala X para…".
- Se ejecuta en el directorio del repo, mostrando la salida en vivo en un bloque colapsable. Un error en un repo no aborta los demás.
- En `--yes` **no** se reinstala nada, salvo que se pase `--deps`.

### 7.6 Asistente de primera vez (`init`)

1. Ferry explica en 3 líneas qué va a pasar.
2. Pide el host del origen (`text`, sugerencia `<hostname>.local`), el usuario remoto (por defecto `$USER`) y el puerto (22).
3. Resuelve el host (`getent hosts`). Si falla con `.local`, sugiere instalar o activar `avahi-daemon` y `libnss-mdns`, o usar la IP.
4. Prueba `ssh -o BatchMode=yes … true`:
   - **Conexión rechazada o timeout** → muestra el bloque **para ejecutar en el origen**:
     ```
     sudo apt install -y openssh-server rsync git python3
     sudo systemctl enable --now ssh
     hostname -I    # para ver la IP
     ```
     Espera "Listo, reintentar" o "Cancelar".
   - **Permiso denegado (sin llave)**:
     1. Si no existe `~/.ssh/id_ed25519`, ofrece crearla con `ssh-keygen -t ed25519` (interactivo, heredando la TTY).
     2. Ejecuta `ssh-copy-id -i <key>.pub user@host` heredando la TTY, para que el usuario escriba la contraseña una vez.
     3. Reintenta.
5. Verifica los requisitos del origen en una sola llamada (`command -v rsync git python3`) y lista los faltantes con el comando apt correspondiente.
6. Corre el inventario como prueba final y muestra "Encontré N skills, M plugins, K proyectos".
7. Guarda la config, con un alias por defecto igual al hostname corto.

## 8. Calidad y pruebas

- `vitest` con fixtures de `$HOME` falsos (origen y destino) en `tests/fixtures/`. Deben incluir:
  - skills con symlinks relativos;
  - un `.skill-lock.json`;
  - `settings.json` con hooks;
  - un `.claude.json` con `oauthAccount` falso, para probar que **nunca** sale del inventario;
  - MCP con secretos, para probar la redacción;
  - proyectos con rutas con espacios y `°`;
  - sesiones con rutas en valores, claves y texto.
- **Tests obligatorios**:
  1. `encodeProjectDir`.
  2. `translateHome` y la frontera de ruta.
  3. `jsonl-rewrite`: valores, claves, texto embebido, líneas inválidas, no reescribir `/app2` y que sea idempotente.
  4. `settings-merge`: uniones, exclusión de `enabledPlugins`, rutas.
  5. Redacción MCP en `inventory.py`, ejecutado con `python3` en el test.
  6. Divergencia de git con repos temporales reales.
  7. Merge de sesiones (prefijo, divergente, idéntico).
  8. `lock.ts` con PIDs simulados.
  9. Que el plan **nunca** contenga borrados.
- **Integración**: `LocalTransport` ejecuta las features completas contra los fixtures y compara el árbol resultante con un snapshot.
- `npm run check` = `tsc --noEmit` + `vitest run`.
- **Prueba manual final** (documentada en el README): sincronizar un repo real con reubicación y comprobar que `claude --resume` lista y abre la sesión en el destino.

## 9. Riesgos y verificaciones pendientes

| ID | Riesgo | Mitigación |
|---|---|---|
| R1 | ~~Esquema de `installed_plugins.json` y `enabledPlugins` sin verificar.~~ **Resuelto en M5** (§3.5). Quedan sin verificar los `source` de marketplace que no son `github` y cómo se ve un marketplace de organización de claude.ai. | Tipos desconocidos se saltan con aviso, sin adivinar. Revisar `known_marketplaces.json` cuando haya un caso real. |
| R2 | Truncado o hash de nombres de proyecto largos en `~/.claude/projects/`. | Avisar si > 200 caracteres. Tras la sincronización, verificar con `claude` en el destino. Documentar la limitación. |
| R3 | Formato interno de sesiones cambia entre versiones de Claude Code. | Aviso si las versiones difieren. Reescritura genérica (recorre todo el JSON) en lugar de campos fijos. |
| R4 | Sesión activa en el origen durante la copia. | Aviso por mtime < 2 min. El merge por prefijo permite re-sincronizar después. |
| R5 | `.env` y backups con secretos en el destino. | Aviso explícito. Backups con permisos 700. Nada se sube fuera de la LAN. |
| R6 | `python3` ausente en el origen. | `init` lo detecta y muestra el comando apt. |
| R7 | Ejecutar `claude-transfer` dentro de Claude Code. | Exclusión de procesos ancestros en `lock.ts` + advertencia. |

## 10. Entregables del repositorio

- Código según §5.3, `package.json` con `"bin": { "claude-transfer": "dist/cli.js" }`, `engines.node >= 20`, scripts `build`, `dev`, `check`.
- `README.md` (español), dirigido a cualquier persona:
  1. Qué es y para qué sirve, con GIF o captura de la TUI si es posible.
  2. Qué se sincroniza y qué **no** (credenciales, etc.), y por qué.
  3. Requisitos de cada máquina (origen y destino).
  4. Instalación: `git clone` → `npm install` → `npm run build` → `npm install -g .`.
  5. Primer uso (`claude-transfer init`), incluida la configuración de SSH en el origen.
  6. Uso de cada feature (TUI y CLI), con ejemplos.
  7. Cómo funciona por dentro: SSH, rsync, inventario, reescritura de rutas, backups.
  8. Seguridad y privacidad.
  9. Limitaciones conocidas (§9) y solución de problemas: mDNS, `ssh-copy-id`, Claude abierto, sesiones que no aparecen en `--resume`.
  10. Cómo desinstalar.
  11. Licencia.
- `README.en.md`: versión en inglés más breve (qué es, instalación, uso básico, seguridad), enlazada desde el README.
- `LICENSE`: MIT. Año y titular a completar por el autor antes de publicar.
- `.gitignore` (node_modules, dist, coverage).

## 11. Plan de implementación (hitos)

| Hito | Contenido | Criterio de aceptación |
|---|---|---|
| M0 | Scaffolding: TS, tsup, vitest, estructura, `cli.ts` con `--help` y `--version`, `strings.ts`, Ferry | `npm run check` verde; `claude-transfer --help` funciona tras `npm install -g .` |
| M1 | `config.ts`, `Transport` (ssh y local), `inventory.py` + tests de redacción y proyectos, `init` | `init` conecta a un origen real y muestra conteos; el inventario nunca contiene secretos (test) |
| M2 | `diff.ts` + `status` (TUI + `--json`) | Estado correcto contra fixtures |
| M3 | `backup.ts`, `lock.ts`, plan/dry-run genérico, **Skills** | Skills con symlinks replicadas; plan sin borrados; backup creado |
| M4 | **Config** (CLAUDE.md, settings merge, scripts, keybindings, agents/commands/output-styles, MCP redactado) | Tests de merge; MCP agregado vía CLI con campos vacíos listados |
| M5 | Verificar R1 y luego **Plugins** (hecho) | Marketplaces y plugins del origen instalados y habilitados igual en el destino |
| M6 | **Codebases**: selección, ruta destino, divergencia, rsync, staging, `jsonl-rewrite`, merge de sesiones, memoria, `state.json` | Prueba manual: `claude --resume` en el destino abre una sesión del origen, con y sin reubicación |
| M7 | Dependencias | Ofrece y ejecuta el gestor correcto por lockfile |
| M8 | README.md, README.en.md, LICENSE, pulido de UI y errores | README cubre §10; flujo TUI completo sin trazas de error crudas |
