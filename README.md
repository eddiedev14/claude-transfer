# claude-transfer

[English version](README.en.md)

`claude-transfer` replica el entorno de Claude Code de una máquina (el **origen**) en la máquina donde lo ejecutas (el **destino**). Trabaja por SSH y rsync dentro de tu red local. Tiene una interfaz de terminal en español con una mascota, **Ferry**, y también comandos directos para usar en scripts.

```
       ~
      _|_
  ___|o_o|___
  \____v____/
 ~~~~~~~~~~~~~~~~~

¿Qué llevamos hoy de una orilla a la otra?
```

Sirve para un caso concreto: tienes un equipo con Claude Code completo (skills, plugins, `CLAUDE.md`, configuración, repos con su memoria y sus sesiones) y otro desactualizado. Desde el desactualizado ejecutas `claude-transfer`, que se conecta al completo y trae lo que elijas. Al terminar, `claude --resume` en el destino abre la sesión que empezaste en el origen.

> Esta versión no incluye GIF ni captura de la interfaz. El bloque de arriba es el arte real de Ferry; el menú se describe más abajo.

## Qué se sincroniza y qué no

| Se sincroniza                                                          | Cómo                                                                                                                                                                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Skills** (`~/.claude/skills/`, `~/.agents/` y su `.skill-lock.json`) | rsync conservando symlinks; el lock se combina por nombre de skill                                                                                                                                            |
| **Plugins**                                                            | Se reinstalan con el CLI de `claude` (marketplaces, plugins y habilitación)                                                                                                                                   |
| **`CLAUDE.md` y configuración**                                        | `CLAUDE.md`, `settings.json` (merge), `keybindings.json`, `agents/`, `commands/`, `output-styles/`, los scripts que referencian los hooks y el `statusLine`, y los servidores MCP de usuario **sin secretos** |
| **Codebases**                                                          | El árbol de trabajo completo del repo (con `.git` y cambios sin commitear), más sus **sesiones**, subagentes, resultados de herramientas y **memoria** de Claude Code                                         |

| Nunca se sincroniza                                                                   | Por qué                                                                                                                                                            |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `~/.claude/.credentials.json`                                                         | Son tus credenciales OAuth. Inicia sesión en cada equipo                                                                                                           |
| `oauthAccount`, `userID`, `machineID` y tokens de `~/.claude.json`                    | Identidad de la cuenta y del equipo. El archivo nunca se copia ni se edita a mano; solo se **leen** las rutas de `projects` y los MCP (ya redactados en el origen) |
| Valores de `env` y `headers` de los MCP                                               | Pueden ser secretos. Se vacían en el origen, antes de salir por la red                                                                                             |
| `settings.local.json`                                                                 | Son overrides de cada máquina                                                                                                                                      |
| Skills sincronizadas por claude.ai (`skills/synced/`)                                 | Las trae tu cuenta                                                                                                                                                 |
| `history.jsonl`, `file-history/`, `todos/`, `cache/`, `telemetry/`, `sessions/`, etc. | Estado local sin valor fuera de su máquina                                                                                                                         |
| Entradas de proyecto de `~/.claude.json` (confianza, `allowedTools`)                  | Consecuencia: Claude te pedirá confiar en cada carpeta la primera vez que la abras en el destino                                                                   |

Todo es **merge seguro**: agrega y actualiza, y **nunca borra** lo que solo existe en el destino. Todo archivo que se va a sobrescribir se respalda antes.

## Requisitos

**Destino** (donde instalas y ejecutas):

- Linux. Node.js 20 o superior, `ssh` y `rsync`.
- `git` para sincronizar repos.
- El CLI `claude` si vas a sincronizar plugins o MCP.
- Opcional: `npm`, `pnpm`, `yarn`, `bun`, `uv` o `poetry`, para que Ferry reinstale dependencias.

**Origen** (no se instala nada propio ahí):

- `openssh-server` activo, `rsync`, `git` y `python3` 3.8 o superior.
- En Debian, Ubuntu o Mint: `sudo apt install -y openssh-server rsync git python3`.

## Instalación

```bash
git clone https://github.com/eddiedev14/claude-transfer
cd claude-transfer
npm install
npm run build
npm install -g .
claude-transfer --version
```

## Primer uso

```bash
claude-transfer init
```

El asistente te pregunta el host del origen (por ejemplo `mi-laptop.local` o una IP), el usuario y el puerto. Después:

1. Resuelve el host. Si es un nombre `.local` y falla, te sugiere instalar `avahi-daemon` y `libnss-mdns`, o usar la IP.
2. Prueba SSH. Si el origen rechaza la conexión, te muestra qué ejecutar **en el origen** (`openssh-server`, `systemctl enable --now ssh`, `hostname -I`) y espera.
3. Si el origen no acepta tu llave, ofrece crearla (`ssh-keygen -t ed25519`) y copiarla con `ssh-copy-id`. Te pide la contraseña del origen una sola vez.
4. Verifica que el origen tenga `rsync`, `git` y `python3`, y corre un inventario de prueba: "Encontré N skills, M plugins, K proyectos".
5. Guarda la configuración en `~/.config/claude-transfer/config.json`.

Ferry no escanea la red: tú indicas el origen.

## Uso

### Menú

```bash
claude-transfer
```

Ferry se conecta una sola vez y reutiliza esa conexión mientras encadenas acciones:

```
📊 Estado / Diff
🧠 Sincronizar Skills
🔌 Sincronizar Plugins
⚙️  Sincronizar CLAUDE.md y configuración
📦 Sincronizar Codebases
🔧 Reconfigurar conexión
👋 Salir
```

Cada acción sigue el mismo patrón: eliges qué traer (lo nuevo y lo desactualizado viene marcado), ves el **plan** (agregar, actualizar, saltar con motivo), confirmas, se ejecuta y recibes un resumen con la ruta del backup. Un error en una acción te devuelve al menú con la causa y el siguiente paso.

### Comandos directos

```bash
claude-transfer status [--json]
claude-transfer sync skills  [opciones]
claude-transfer sync plugins [opciones]
claude-transfer sync config  [opciones]
claude-transfer sync repos   [opciones] [--repo <ruta-origen>[=<ruta-destino>]]...
```

| Opción             | Efecto                                                                            |
| ------------------ | --------------------------------------------------------------------------------- |
| `-y`, `--yes`      | No pregunta; aplica lo pendiente                                                  |
| `--dry-run`        | Muestra el plan y termina sin escribir                                            |
| `--only a,b,c`     | Limita a esos elementos (skills, plugins, archivos o repos por nombre de carpeta) |
| `--force`          | Incluye elementos divergentes, con backup                                         |
| `--source <alias>` | Usa otro origen de la configuración                                               |
| `--no-deps`        | (repos) No ofrece reinstalar dependencias                                         |
| `--deps`           | (repos) Reinstala dependencias aun con `--yes`                                    |

Códigos de salida: `0` ok, `1` error, `2` abortado, `3` bloqueado (Claude abierto en el destino o falta la configuración), `4` falló la conexión SSH.

Sin terminal interactiva, o con `--yes`, Ferry no anima nada: imprime líneas de progreso simples. La mascota se desactiva con `ui.mascot: false`, con `NO_COLOR` o sin TTY.

### Estado

```bash
claude-transfer status
```

Solo lectura. Compara el origen con este equipo y muestra por categoría qué falta o difiere: skills (`nueva`, `desactualizada`, `solo en destino`), plugins, configuración, MCP y repos (`no existe en destino`, `desactualizado`, `⚠ divergente`, sesiones y memoria faltantes). Avisa si la versión de Claude Code difiere. `--json` emite lo mismo estructurado.

### Skills

```bash
claude-transfer sync skills --dry-run
claude-transfer sync skills --only mi-skill,otra-skill
```

Una skill puede ser un directorio o un symlink hacia `~/.agents/skills/<nombre>`. Ferry copia el enlace y también su destino. Un enlace absoluto dentro de `$HOME` se recrea con la ruta traducida; uno que apunta fuera de `$HOME` se copia como directorio real, con aviso.

### Plugins

```bash
claude-transfer sync plugins
```

Ferry instala los marketplaces y plugins de scope usuario que faltan y deja la habilitación igual que en el origen, siempre con el CLI de `claude`. Si un marketplace declara un comando que exige aceptación, Ferry te muestra el comando y su sha256 y pide confirmación explícita. Con `--yes` ese plugin se omite, salvo que uses `--force`. Los plugins ya instalados con otra versión no se actualizan: se informan como saltados. La configuración de usuario de un plugin no se transfiere.

### CLAUDE.md y configuración

```bash
claude-transfer sync config
```

- `CLAUDE.md`: copia con backup; si difiere, ves el diff.
- `settings.json`: merge profundo, gana el origen. Las listas de permisos se unen sin duplicados. `enabledPlugins` lo gestiona Plugins. Las rutas bajo el HOME del origen se traducen.
- Scripts referenciados por `hooks` y `statusLine`: se copian si están dentro del HOME del origen; los de fuera solo generan un aviso.
- MCP de usuario: se agregan los que no existen en el destino, con `claude mcp add-json -s user`, y con los campos secretos **vacíos**. El resumen te dice qué completar. Los que ya existen no se tocan (salvo con `--force`, que respalda el actual).

### Codebases

```bash
# Elegir en el menú
claude-transfer sync repos

# Con la misma ruta (el HOME se traduce solo)
claude-transfer sync repos --repo /home/ana/proyectos/app --dry-run

# Con otra ruta en el destino (reubicación)
claude-transfer sync repos --repo /home/ana/proyectos/app=/home/bea/trabajo/app

# Con --yes: copia y, además, reinstala dependencias
claude-transfer sync repos --yes --deps
```

Solo aparecen los proyectos que Claude Code conoce en el origen **y** que tienen git. La lista muestra rama, cambios sin commitear (●), tamaño, número de sesiones, memoria (🧠) y estado en el destino.

Para cada repo Ferry pregunta dónde dejarlo (por defecto, la misma ruta con el HOME traducido). Si eliges otra, **reescribe las rutas** dentro de sesiones y memoria para que `claude --resume` funcione. Valida que la ruta sea absoluta, se pueda crear y no pise otro repo distinto.

- **Código:** rsync del árbol completo con exclusiones configurables (por defecto `node_modules`, `.venv`, `venv`, `__pycache__`, `dist`, `build`, `.next`, `.turbo`, `.cache`, `target`, `.git/index.lock`). No usa `.gitignore`, así que se copian los `.env` (Ferry avisa).
- **Sesiones y memoria:** una sesión que el origen continuó reemplaza a la del destino (con backup). Una sesión que continuaste en el destino se salta. La memoria se combina por archivo: gana el origen y se conserva lo que solo existe en el destino.
- **Divergencia:** si el destino tiene trabajo que el origen no tiene (commits propios, cambios sin commitear o cambios desde la última sincronización), el repo se marca `⚠ divergente` y se **salta**. En el menú puedes elegir forzarlo; en la línea de comandos, con `--force`. En ambos casos se respalda todo lo que cambie.
- **Dependencias:** al final Ferry detecta lockfiles en la raíz de cada repo copiado y ofrece reinstalar:

| Lockfile                 | Comando                                                              |
| ------------------------ | -------------------------------------------------------------------- |
| `package-lock.json`      | `npm ci`                                                             |
| `pnpm-lock.yaml`         | `pnpm install --frozen-lockfile`                                     |
| `yarn.lock`              | `yarn install --immutable` (yarn 2 o superior) o `--frozen-lockfile` |
| `bun.lock` / `bun.lockb` | `bun install`                                                        |
| `uv.lock`                | `uv sync`                                                            |
| `poetry.lock`            | `poetry install`                                                     |

Solo se ofrecen los gestores instalados en el destino; para el resto Ferry dice qué instalar. `requirements.txt` sin `uv.lock` solo se informa. Con `--yes` no se instala nada salvo que agregues `--deps`. Un error en un repo no detiene los demás.

Para continuar una sesión en el destino: `cd <ruta-del-repo> && claude --resume`.

## Cómo funciona por dentro

- **Una sola dirección.** Siempre corre en el destino y "jala" del origen. Para invertirla, instálalo en el otro equipo y apunta al primero.
- **SSH multiplexado.** Una conexión con `ControlMaster`, `BatchMode` (salvo en `init`) y `ConnectTimeout=8`, reutilizada por todas las operaciones y por rsync (`-e "ssh …"`).
- **Inventario.** Un script de Python sin dependencias, embebido en el programa, se ejecuta en el origen con `ssh host python3 -`. Devuelve un solo JSON con skills, plugins, configuración, MCP redactados y proyectos. El destino corre el mismo script localmente para comparar. En el origen no se invoca `claude`.
- **Plan antes de escribir.** Cada acción se construye como una lista de pasos (`agregar`, `actualizar`, `saltar`, `divergente`), se muestra y solo se ejecuta tras confirmar. Para rsync, el plan sale de `rsync -n --itemize-changes`. El plan no tiene acciones de borrado.
- **Reescritura de rutas.** Cada línea de un `.jsonl` se parsea como JSON y se recorren valores, claves de objeto y rutas embebidas en texto, respetando la frontera de ruta (`/home/u/app` no reescribe `/home/u/app2`). Nunca se hace un reemplazo sobre la línea cruda. Las líneas que no parsean se copian sin cambios y se avisan. Se conservan los mtimes porque `--resume` ordena por ellos.
- **Nombre del proyecto.** Claude Code nombra cada carpeta de `~/.claude/projects/` reemplazando todo carácter fuera de `[A-Za-z0-9-]` por `-`. Como esa transformación pierde información, en el destino Ferry reutiliza una carpeta existente cuyas sesiones tengan el mismo `cwd` antes de calcular el nombre.
- **Staging.** Las sesiones se copian primero a `~/.cache/claude-transfer/staging/`, se reescriben ahí y recién después se mezclan en `~/.claude/projects/`, de forma atómica (archivo temporal + rename). El staging se limpia al terminar, incluso con `--dry-run`.
- **Backups.** Cada ejecución que escribe abre una carpeta en `~/.local/share/claude-transfer/backups/<fecha>/` (permisos 700) con los archivos sobrescritos bajo su ruta absoluta y un `manifest.json`. Se conservan las últimas 10 sesiones (configurable en `backups.retention`); es lo único que la herramienta borra.
- **Registro de sincronizaciones.** `~/.local/state/claude-transfer/state.json` guarda, por cada par origen-destino, el `HEAD` y el hash de cambios del destino tras copiar. Así Ferry distingue "el destino está como lo dejé" de "alguien trabajó ahí".
- **Claude abierto.** Antes de escribir, Ferry busca procesos de Claude Code del usuario en el destino (archivos de `~/.claude/sessions/` y `pgrep`). Si hay, muestra PID y carpeta, y espera a que los cierres. Sin terminal sale con código 3. Si ejecutaste Ferry desde la terminal de Claude Code, esos procesos ancestros se excluyen con una advertencia.

### Configuración

`~/.config/claude-transfer/config.json` (respeta `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` y `XDG_CACHE_HOME`):

```jsonc
{
  "version": 1,
  "defaultSource": "laptop",
  "sources": {
    "laptop": {
      "host": "mi-laptop.local",
      "user": "<usuario>",
      "port": 22,
      "identityFile": "~/.ssh/id_ed25519",
    },
  },
  "repos": { "excludes": ["node_modules", ".venv", "dist"] },
  "backups": { "retention": 10 },
  "ui": { "mascot": true },
}
```

## Seguridad y privacidad

- Ferry solo habla con el origen que configuraste, por SSH. No contacta ningún otro servicio ni envía telemetría.
- Las credenciales y la identidad de la cuenta nunca se copian (ver la tabla de arriba). La redacción de los MCP ocurre en el origen, antes de salir por la red: se vacían los valores de `env` y `headers`, los valores que siguen a flags con `key`, `token`, `secret`, `password` o `auth`, y los parámetros de URL con esos nombres.
- Nunca se borra nada en el destino ni se pasa `--delete` a rsync. Nada se sobrescribe sin backup.
- `claude` se invoca siempre con stdin cerrado y con timeout, y `~/.claude.json` solo se modifica con `claude mcp add-json`.
- Los `.env` de un repo se copian con el resto del árbol, y los backups pueden contener archivos con secretos. Por eso los backups tienen permisos 700 y la herramienta avisa antes de copiar archivos de entorno.
- Los errores se muestran en español con causa y siguiente paso. Un stack trace solo aparece con `DEBUG=claude-transfer`.

## Limitaciones conocidas y solución de problemas

**Limitaciones**

- El formato de `~/.claude` es interno y puede cambiar entre versiones de Claude Code. Ferry ignora claves desconocidas y avisa si las versiones del origen y del destino difieren; no actualiza Claude Code. Verificado con la 2.1.337.
- Marketplaces de plugins: solo se verificó el origen `github`. Los tipos desconocidos se saltan con aviso, sin adivinar.
- Si el nombre codificado de un proyecto supera 200 caracteres, Claude Code podría truncarlo con un hash. Ferry avisa; verifica con `claude --resume`.
- Una sesión modificada hace menos de 2 minutos en el origen se marca como posible sesión activa: lo copiado puede quedar incompleto. Vuelve a sincronizar después; el merge por prefijo lo permite.
- Como no se borra, los archivos que eliminas en el origen permanecen en el destino. `status` los distingue.
- La divergencia se detecta con `git status` y el diff contra `HEAD`: editar un archivo **sin trackear** en el destino después de una sincronización no se detecta como trabajo propio. Sigue habiendo backup antes de sobrescribir.
- rsync compara fecha (en segundos) y tamaño. Un archivo que cambia en el mismo segundo y con el mismo tamaño que su copia anterior no se vuelve a copiar.
- Las entradas de proyecto de `~/.claude.json` no se transfieren (ver arriba).

**Problemas frecuentes**

- _No resuelve `mi-laptop.local`._ mDNS no está activo. En el equipo que ejecuta Ferry instala `avahi-daemon` y `libnss-mdns`, o configura el origen con su IP (`hostname -I` en el origen).
- _`Permission denied` en SSH._ Deja que `claude-transfer init` ejecute `ssh-copy-id`. Si sigue fallando, en el origen revisa que `~/.ssh` tenga permisos 700 y `authorized_keys` 600.
- _"La huella SSH del origen cambió"._ Si reinstalaste el origen, borra la línea vieja con `ssh-keygen -R <host>`. Si no, no sigas: alguien podría estar suplantándolo.
- _"Claude Code está abierto aquí"._ Ciérralo (revisa también otras terminales y editores con la extensión de Claude Code) y elige "Listo, reintentar".
- _La sesión no aparece en `claude --resume`._ Ejecuta `claude --resume` **dentro de la carpeta del repo en el destino**. Revisa que la ruta destino sea la que indicaste, que las versiones de Claude Code no difieran mucho y que no haya un aviso de ruta demasiado larga.
- _Falla un MCP o un plugin._ Ferry necesita el CLI `claude` en el destino (`which claude` o `~/.local/bin/claude`).

**Prueba manual de extremo a extremo**

1. En el origen, ten un repo git con una sesión de Claude Code.
2. En el destino: `claude-transfer sync repos --repo <ruta-origen>=<otra-ruta-destino> --dry-run`, revisa el plan y repite sin `--dry-run` (con Claude Code cerrado).
3. `cd <otra-ruta-destino> && claude --resume`: debe listar y abrir la sesión.
4. Repite con la ruta por defecto (sin `=destino`) para el caso sin reubicación.

## Desinstalar

```bash
npm uninstall -g claude-transfer
rm -rf ~/.config/claude-transfer ~/.local/state/claude-transfer ~/.cache/claude-transfer
rm -rf ~/.local/share/claude-transfer   # backups: revísalos antes, pueden tener secretos o trabajo que quieras recuperar
```

La conexión SSH compartida se cierra sola a los 120 segundos de inactividad. Lo que Ferry copió a `~/.claude` y a tus repos es tuyo y se queda donde está.

## Licencia

MIT. Ver [LICENSE](LICENSE).
