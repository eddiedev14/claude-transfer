# claude-transfer

CLI con TUI en español (mascota **Ferry**). Replica el entorno de Claude Code de una máquina **origen** en la máquina local (**destino**) vía SSH + rsync por LAN. Sincroniza skills, plugins, CLAUDE.md y configuración (con MCP de usuario sin secretos) y codebases git, junto con sus sesiones (`claude --resume`) y su memoria.

**La especificación completa está en `claude-transfer.spec.md` y es la fuente de verdad.** Léela antes de implementar cualquier cosa. Si una tarea contradice la spec, detente y pregunta al usuario; no improvises.

## Estado

Hitos M0 → M8 de la spec (§11) implementados. Pendiente: la prueba manual de extremo a extremo contra un origen real (spec §8) y la aprobación del autor. Cada cambio termina con `npm run check` en verde.

## Stack

- Node ≥ 20, TypeScript (strict), ESM.
- `@clack/prompts`, `picocolors`, `execa`, `zod`. Dev: `tsup`, `vitest`, `typescript`.
- Cualquier dependencia nueva requiere justificación.
- `src/remote/inventory.py`: Python 3.8+ **sin dependencias**. Se embebe en el bundle y se ejecuta en el origen con `ssh host python3 -`.

## Comandos

```bash
npm install
npm run dev -- <args>     # ejecutar desde src
npm run build             # tsup → dist/cli.js
npm run check             # tsc --noEmit + vitest run
npm install -g .          # instalar el comando global claude-transfer
```

## Arquitectura (resumen; detalle en spec §5)

- `transport/`: interfaz `Transport` con `SshTransport` (ControlMaster, BatchMode) y `LocalTransport` (HOME falso para tests). Las features **nunca** llaman ssh/rsync directo; siempre pasan por `Transport`.
- `remote/inventory.py`: un solo JSON con todo lo del origen. El destino corre el mismo script localmente para comparar.
- `core/`: diff, backup, lock, paths, jsonl-rewrite, settings-merge, git-state, state, deps, claude-cli.
- `features/`: status, skills, plugins, config, repos, init. Todas siguen el patrón **inventario → plan → vista previa → confirmar → ejecutar → resumen**.
- `ui/strings.ts`: **todas** las cadenas visibles al usuario, en español neutro. El código, los comentarios y los commits van en inglés.

## Invariantes (no negociables)

1. **Nunca borrar en el destino.** Nada de `rsync --delete` ni `unlink` de archivos del usuario. La única excepción es podar backups viejos de la herramienta.
2. **Backup antes de sobrescribir** cualquier archivo, en `~/.local/share/claude-transfer/backups/<ts>/` (permisos 700).
3. **Nunca transferir credenciales ni identidad**:
   - `.credentials.json`;
   - `oauthAccount`, `userID` y `machineID` de `~/.claude.json`;
   - valores de `env` y `headers` de MCP (se redactan **en el origen**, dentro de `inventory.py`).
4. **Nunca escribir `~/.claude.json` a mano.** Solo vía `claude mcp add-json`.
5. **Invocar `claude` siempre con stdin cerrado y con timeout** (`core/claude-cli.ts`). Si no, abre una sesión interactiva.
6. **Bloquear escrituras si Claude Code está abierto en el destino.** Se excluyen los procesos ancestros, con advertencia.
7. **Nada hardcodeado**: ni usuario, ni `$HOME`, ni hostnames, ni rutas personales. El repo es público. Usa `translateHome` cuando difieran los HOME.
8. Los procesos externos se lanzan con array de argumentos. Las rutas para la shell remota pasan por `shellQuote`, porque hay rutas reales con espacios y `°`.
9. **La reescritura de rutas en `.jsonl` trabaja sobre el JSON parseado**: valores, claves y texto embebido, respetando la frontera de ruta. Nunca hagas replace sobre la línea cruda.
10. **Ser tolerante con el formato interno de Claude Code**: ignorar claves desconocidas y avisar si las versiones difieren.

## Pruebas

- vitest con fixtures de HOME falsos en `tests/fixtures/`. Los tests obligatorios están listados en spec §8; no marques un hito como terminado sin ellos.
- Los tests de `inventory.py` lo ejecutan con `python3` real.
- Los tests de git crean repos temporales reales.
- No hacer pruebas contra el `~/.claude` real del desarrollador. Usar `LocalTransport` + fixtures.

## Antes de implementar Plugins (M5)

El esquema de `~/.claude/plugins/installed_plugins.json` y de `enabledPlugins` **no está verificado** (riesgo R1). Pide al usuario acceso a una máquina con plugins de marketplace instalados, o una copia de esos archivos, y ajusta el parser y los fixtures antes de escribir la feature.

## Convenciones

- Commits pequeños por hito, en inglés, estilo Conventional Commits.
- Los errores al usuario los da Ferry en español, con causa y siguiente paso. Nunca se muestra un stack trace, salvo con `DEBUG=claude-transfer`.
- No agregues features fuera de la spec (Doctor, sincronizar todo, deshacer, bidireccional, etc.). Si parecen necesarias, proponlas al usuario.
