/**
 * Every user-visible string lives here, in neutral Spanish.
 * Code, comments and commits stay in English.
 */

function listPaths(paths: string[], shown = 5): string {
  const head = paths.slice(0, shown).map((p) => `«${p}»`).join(', ');
  return paths.length > shown ? `${head} y ${paths.length - shown} más` : head;
}

export const S = {
  appName: 'claude-transfer',

  help: (version: string): string =>
    `claude-transfer ${version}
Replica el entorno de Claude Code de otra máquina en esta, por SSH + rsync.

Uso:
  claude-transfer                         Menú interactivo con Ferry
  claude-transfer init                    Asistente de primera vez
  claude-transfer status [--json]         Estado/diferencias (solo lectura)
  claude-transfer sync skills  [opciones]
  claude-transfer sync plugins [opciones]
  claude-transfer sync config  [opciones]
  claude-transfer sync repos   [opciones] [--repo <ruta-origen>[=<ruta-destino>]]...
  claude-transfer --help | --version

Opciones comunes de sync:
  -y, --yes          no preguntar; aplicar la selección por defecto (todo lo pendiente)
      --dry-run      mostrar el plan y salir sin escribir
      --only a,b,c   limitar a esos elementos (nombres de skill/plugin/archivo/repo)
      --force        incluir elementos divergentes (con backup)
      --source <alias>  usar otro origen definido en la configuración
      --no-deps      (repos) no ofrecer reinstalar dependencias
      --deps         (repos) reinstalar dependencias aun con --yes

Códigos de salida:
  0 ok · 1 error · 2 abortado por la persona usuaria · 3 bloqueado (Claude abierto
  en el destino o falta la configuración) · 4 falló la conexión SSH
`,

  version: (version: string): string => `claude-transfer ${version}`,

  ferry: {
    greetings: [
      '¡Ancla arriba! ¿Qué llevamos hoy de una orilla a la otra?',
      'Buen día. El muelle está libre y el motor ya calienta.',
      'Ferry a bordo. Dime qué cargamos y zarpamos.',
      '¡Listo para cruzar! Yo llevo la carga, tú eliges el rumbo.',
    ],
    celebrations: [
      '¡Llegamos a puerto! Todo descargado sin mojarse.',
      'Travesía completa. Sin una gota de agua en la carga.',
      '¡Listo! Esta orilla ya se parece a la otra.',
      'Cruce terminado. Pide otro cuando quieras.',
    ],
    farewells: ['Hasta la próxima marea.', 'Amarro el ferry. ¡Nos vemos!'],
  },

  main: {
    needsTty: 'El menú necesita una terminal interactiva.',
    needsTtyHint: 'Desde un script usa los comandos directos: claude-transfer status o claude-transfer sync <skills|plugins|config|repos>.',
    connecting: (alias: string, host: string): string => `Conectando con ${alias} (${host})…`,
    connected: (alias: string, host: string): string => `Conectado con ${alias} (${host}).`,
    prompt: '¿Qué hacemos?',
    items: {
      status: '📊 Estado / Diff',
      skills: '🧠 Sincronizar Skills',
      plugins: '🔌 Sincronizar Plugins',
      config: '⚙️  Sincronizar CLAUDE.md y configuración',
      repos: '📦 Sincronizar Codebases',
      init: '🔧 Reconfigurar conexión',
      exit: '👋 Salir',
    },
    cancelled: 'Cancelado; vuelvo al menú.',
    failedBack: 'Eso no salió bien; vuelvo al menú.',
    connectionLost: 'Perdí la conexión con el origen.',
  },

  errors: {
    unexpected: 'Algo salió mal y no es un caso que Ferry conozca.',
    unexpectedHint: 'Vuelve a intentarlo. Si persiste, ejecuta con DEBUG=claude-transfer para ver el detalle.',
    unknownOption: (name: string): string => `Opción no reconocida: ${name}`,
    missingValue: (name: string): string => `A la opción ${name} le falta su valor.`,
    unknownCommand: (name: string): string => `No conozco el comando «${name}».`,
    unknownSyncTarget: (name: string | undefined): string =>
      name === undefined
        ? 'Falta indicar qué sincronizar: skills, plugins, config o repos.'
        : `No sé sincronizar «${name}». Usa skills, plugins, config o repos.`,
    seeHelp: 'Usa claude-transfer --help para ver los comandos disponibles.',
    needsTty: 'Este asistente necesita una terminal interactiva.',
    needsTtyHint: 'Ejecuta claude-transfer init desde una terminal, no desde un script ni con la salida redirigida.',
    noConfig: 'Todavía no hay una conexión configurada.',
    noConfigHint: 'Ejecuta claude-transfer init para configurarla.',
    configUnreadable: (file: string, detail: string): string => `No pude leer la configuración en ${file}: ${detail}`,
    configInvalid: (file: string, detail: string): string => `La configuración en ${file} no es válida: ${detail}`,
    configHint: 'Corrige el archivo o bórralo y vuelve a ejecutar claude-transfer init.',
    unknownSource: (alias: string, known: string[]): string =>
      `No existe el origen «${alias}». Orígenes configurados: ${known.join(', ') || '(ninguno)'}.`,
    cancelled: 'Cancelado. No cambié nada.',
  },

  transport: {
    timeout: (what: string, seconds: number): string => `${what} tardó más de ${seconds} s y lo corté.`,
    spawnFailed: (cmd: string, detail: string): string => `No pude ejecutar ${cmd}: ${detail}`,
    spawnFailedHint: (cmd: string): string => `Revisa que ${cmd} esté instalado y en el PATH.`,
    sshFailed: 'No pude conectarme al origen por SSH.',
    sshHints: {
      refused: 'Revisa que el origen esté encendido, que openssh-server esté activo (sudo systemctl enable --now ssh) y que host y puerto sean correctos. claude-transfer init reconfigura la conexión.',
      timeout: 'Revisa que ambos equipos estén en la misma red y que el firewall del origen permita el puerto SSH.',
      dns: 'No encuentro ese nombre en la red. Revisa el host o usa la IP del origen con claude-transfer init (los nombres .local necesitan avahi-daemon y libnss-mdns).',
      denied: 'El origen no aceptó tu llave. Ejecuta claude-transfer init para copiarla con ssh-copy-id.',
      'hostkey-unknown': 'Conéctate una vez a mano con ssh <usuario>@<host>, acepta la huella y vuelve a intentar.',
      'hostkey-changed': 'Si reinstalaste el origen, borra la línea vieja con ssh-keygen -R <host>. Si no, no sigas: alguien podría estar suplantándolo.',
      'ssh-unknown': 'Prueba ssh <usuario>@<host> a mano para ver el error completo, o reconfigura con claude-transfer init.',
      spawn: 'Revisa que ssh esté instalado y en el PATH.',
    } as Record<string, string>,
    timeoutHint: 'Vuelve a intentarlo; si el origen es lento o la red está saturada, reduce lo que sincronizas con --only.',
    stepFailed: 'No terminó bien',
    inventoryFailed: 'El inventario del origen falló.',
    inventoryInvalid: 'El inventario del origen no tiene el formato esperado.',
    inventorySchema: (got: unknown): string => `El inventario usa el esquema ${String(got)}, que esta versión no entiende.`,
    inventoryHint: 'Actualiza claude-transfer o revisa que python3 (3.8 o superior) funcione en el origen.',
    rsyncDeleteForbidden: 'Ferry nunca borra en el destino: rsync no puede recibir opciones --delete.',
  },

  lock: {
    blocked: (who: string): string => `Claude Code está abierto en esta máquina (${who}); no escribo nada mientras siga abierto.`,
    blockedHint: 'Cierra Claude Code y vuelve a ejecutar el comando.',
    ancestors: (who: string): string =>
      `Ejecutaste claude-transfer desde Claude Code (${who}). Sigo, pero cierra esa sesión antes de usar lo sincronizado.`,
    prompt: (who: string): string => `Claude Code está abierto aquí (${who}). Ciérralo para poder escribir.`,
    retry: 'Listo, reintentar',
    cancel: 'Cancelar',
  },

  plan: {
    kinds: { add: 'agregar', update: 'actualizar', skip: 'saltar', divergent: '⚠ divergente' },
    counts: (add: number, update: number, skip: number, divergent: number): string =>
      `Plan: ${add} por agregar, ${update} por actualizar, ${skip} por saltar, ${divergent} divergentes. No se borra nada en el destino.`,
    rsyncFailedHint: 'Revisa que el origen siga encendido y accesible y que la ruta exista; luego vuelve a intentar.',
    connectionLost:
      'se perdió la conexión con el origen a mitad de la copia; vuelve a ejecutar el comando para continuar donde quedó (lo ya copiado no se repite)',
    connectionLostHint: 'Revisa que el origen siga encendido, sin suspenderse y accesible por la red; luego vuelve a ejecutar el mismo comando.',
    rsyncPermissionHint: 'Hay archivos o carpetas que el origen no deja leer. Corrige sus permisos o agrégalos a repos.excludes en la configuración y vuelve a intentar.',
    rsyncFailed: (from: string, detail: string): string => `rsync no pudo leer ${from}${detail ? `: ${detail}` : ''}`,
    unreadablePaths: (paths: string[]): string =>
      `no pude leer ${listPaths(paths)} (permisos u otro error); se copia todo lo demás. Para ignorarlo agrégalo a repos.excludes en la configuración`,
    vanishedPaths: (paths: string[]): string => `desaparecieron del origen durante la copia: ${listPaths(paths)}`,
    partialUnknown: (detail: string): string => `rsync terminó con una copia parcial${detail ? ` (${detail})` : ''}; se copia todo lo demás`,
    files: (added: number, updated: number): string => `${added} nuevos, ${updated} cambiados`,
    dryRun: 'Modo --dry-run: no escribí nada.',
    confirm: '¿Aplico este plan?',
    needsConfirm: 'Hace falta confirmar el plan y no hay terminal interactiva.',
    needsConfirmHint: 'Usa --yes para aplicarlo sin preguntar o --dry-run para solo verlo.',
    nothingToDo: 'Todo está al día: no hay nada que copiar.',
    nothingRunnable: (divergent: number, skipped: number): string =>
      [
        'No hay nada que copiar ahora.',
        divergent > 0
          ? `${divergent} ${divergent === 1 ? 'elemento se saltó porque diverge' : 'elementos se saltaron porque divergen'} del origen: usa --force (o elígelos en la TUI) para aplicarlos con backup.`
          : null,
        skipped > 0 ? `${skipped} ${skipped === 1 ? 'elemento se saltó' : 'elementos se saltaron'} por el motivo indicado en el plan.` : null,
      ]
        .filter((part) => part !== null)
        .join(' '),
    noneSelected: 'No elegiste nada. No cambié nada.',
    unknownItems: (names: string[]): string => `No encuentro en el origen: ${names.join(', ')}.`,
    unknownItemsHint: 'Revisa los nombres con claude-transfer status.',
  },

  sync: {
    connecting: (alias: string): string => `Conectando con ${alias}…`,
    reading: 'Leyendo el inventario del origen y del destino…',
    planning: 'Armando el plan…',
    applying: 'Copiando…',
    done: 'Listo',
    backupAt: (dir: string): string => `Respaldo de lo sobrescrito: ${dir}`,
    backupEmpty: (dir: string): string => `No se sobrescribió nada; sesión de respaldo vacía en ${dir}`,
    failures: (n: number): string => `${n} ${n === 1 ? 'elemento falló' : 'elementos fallaron'}; el resto se aplicó.`,
    failedItem: (item: string, detail: string): string => `${item}: ${detail}`,
    summary: (done: number, skipped: number): string => `Aplicados: ${done}. Saltados: ${skipped}.`,
  },

  skills: {
    selectPrompt: 'Skills a sincronizar',
    labelState: (name: string, state: string): string => `${name} (${state})`,
    dstIsDir: 'en el destino es un directorio real y el origen es un enlace; no lo reemplazo',
    dstIsLink: 'en el destino es un enlace y el origen es un directorio real; no lo reemplazo',
    brokenLink: 'enlace roto en el origen',
    unreadableLink: 'no pude leer el destino del enlace en el origen',
    chainedLink: 'el enlace apunta a otro enlace; esa cadena no se replica',
    outsideHome: 'el enlace apunta fuera de $HOME; copio el contenido como directorio real',
    upToDate: 'ya está igual',
    copyDir: 'copia el directorio',
    copyLink: 'copia el enlace y su destino',
    recreateLink: (target: string): string => `recrea el enlace hacia ${target} y copia su destino`,
    copyContent: 'copia el contenido como directorio real',
    lockEntries: (n: number): string => `${n} ${n === 1 ? 'entrada' : 'entradas'} del lock`,
    lockUnreadable: 'el lock del destino no es JSON válido; no lo toco',
    lockItem: '~/.agents/.skill-lock.json',
    linkNotDir: 'el destino del enlace no es un directorio en el origen',
  },

  config: {
    selectPrompt: 'Qué sincronizar de CLAUDE.md y configuración',
    groups: {
      'CLAUDE.md': 'CLAUDE.md global',
      'settings.json': 'settings.json (merge)',
      hooks: 'Scripts de hooks y statusLine',
      'keybindings.json': 'Atajos de teclado',
      agents: 'Subagentes',
      commands: 'Slash commands',
      'output-styles': 'Estilos de salida',
      mcp: 'Servidores MCP de usuario (sin secretos)',
    },
    groupLabel: (label: string, changes: number): string => `${label} (${changes} ${changes === 1 ? 'cambio' : 'cambios'})`,
    onlyHint: (names: readonly string[]): string => `Elementos válidos para --only: ${names.join(', ')}.`,
    copyFile: 'copia el archivo',
    copyDir: 'mezcla el directorio (no borra nada)',
    copyScript: 'copia el script',
    mergeSettings: (keys: string[]): string => `merge profundo; claves: ${keys.join(', ')}`,
    settingsUnreadable: 'el settings.json del destino no es JSON válido; no lo toco',
    mcpAdd: (n: number): string => `agrega el servidor con ${n} ${n === 1 ? 'campo vacío' : 'campos vacíos'} por completar`,
    mcpExists: 'ya existe en el destino; no lo toco (podría tener secretos reales)',
    mcpReplace: 'reemplaza la definición actual (queda respaldada)',
    mcpNoClaude: 'no encontré el comando claude en el destino',
    mcpUnreadable: 'no pude leer la definición actual en el destino; no la reemplazo',
    outsideHome: (file: string): string => `el hook usa ${file}, fuera de $HOME y ausente aquí: instálalo a mano si lo necesitas`,
    diffHeader: (file: string): string => `Diferencias en ${file} (- destino, + origen):`,
    diffTruncated: (n: number): string => `… ${n} líneas más`,
    openPager: '¿Abro el diff completo en $PAGER?',
    fillInTitle: 'Servidores MCP que necesitan que completes campos (se agregaron vacíos por seguridad):',
    fillIn: (name: string, fields: string[]): string => `  ${name}: ${fields.join(', ')}`,
    fillInHow: 'Edítalos con: claude mcp remove -s user <nombre>  y luego  claude mcp add-json -s user <nombre> \'{...}\'',
    upToDate: 'ya está igual',
  },

  plugins: {
    selectPrompt: 'Marketplaces y plugins a sincronizar',
    marketplaceItem: (name: string): string => `marketplace ${name}`,
    noClaude: 'No encuentro el comando claude en esta máquina; los plugins se instalan con él.',
    noClaudeHint: 'Instala Claude Code aquí (o agrega claude al PATH) y vuelve a ejecutar el comando.',
    unrecognized: 'No reconocí el formato de installed_plugins.json del origen; no adivino qué instalar.',
    unrecognizedHint: 'Revisa que Claude Code del origen sea una versión reciente y comparte el archivo si el problema persiste.',
    marketplaceListFallback: 'No pude leer la lista de marketplaces con claude; uso el archivo known_marketplaces.json del destino.',
    addGithub: (repo: string): string => `agrega el marketplace desde GitHub (${repo})`,
    addUrl: (url: string): string => `agrega el marketplace desde ${url}`,
    addLocal: (to: string): string => `copia el marketplace a ${to} y lo agrega`,
    byAccount: 'lo trae tu cuenta de claude.ai',
    unknownSource: 'no reconozco el tipo de origen de este marketplace',
    localOutsideHome: 'el marketplace local está fuera de $HOME; cópialo y agrégalo a mano',
    install: (id: string): string => `instala ${id}`,
    installDisabled: 'instala y lo deja deshabilitado, como en el origen',
    enable: 'habilita (en el origen está habilitado)',
    disable: 'deshabilita (en el origen está deshabilitado)',
    marketplaceUnknown: (mkt: string): string => `el marketplace «${mkt}» no está en el origen ni en el destino`,
    marketplaceNotAvailable: (mkt: string): string => `el marketplace «${mkt}» no está disponible en el destino`,
    versionDiffers: (src: string | null, dst: string | null): string =>
      `la versión difiere (origen ${src ?? '?'}, destino ${dst ?? '?'}); no actualizo plugins ya instalados`,
    commandTitle: (id: string): string => `El marketplace de ${id} declara un comando que se ejecutaría al instalarlo:`,
    commandShown: (text: string, sha: string): string => `  ${text}\n  sha256: ${sha}`,
    commandAccept: (id: string): string => `¿Acepto ese comando para instalar ${id}?`,
    commandSkippedYes: 'declara un comando que hay que aceptar; con --yes lo salto (usa --force para aceptarlo)',
    commandDeclined: 'no aceptaste el comando que declara el marketplace',
    commandRefused: 'instalación rechazada por el comando declarado y sin huella para aceptarlo',
    marketplaceFailed: (mkt: string): string => `no se pudo agregar el marketplace «${mkt}»`,
    upToDate: 'ya está igual',
    restart: 'Reinicia Claude Code para que cargue los cambios de plugins.',
  },

  repos: {
    selectPrompt: 'Codebases a sincronizar',
    searchHint: 'Escribe para filtrar por nombre',
    label: (name: string, srcPath: string, branch: string | null, dirty: boolean, size: string | null, sessions: number, memory: boolean, state: string): string =>
      [
        name,
        srcPath,
        branch ?? '(sin rama)',
        dirty ? '●' : null,
        size,
        `${sessions} ${sessions === 1 ? 'sesión' : 'sesiones'}`,
        memory ? '🧠' : null,
        state,
      ]
        .filter((part) => part !== null)
        .join(' · '),
    sizing: 'Calculando tamaños…',
    wherePrompt: (name: string): string => `¿Dónde dejo «${name}»?`,
    needsAbsolute: 'La ruta debe ser absoluta (empieza con /).',
    unknownRepos: (paths: string[]): string => `El origen no tiene estos repos con git: ${paths.join(', ')}.`,
    unknownReposHint: 'Revisa las rutas con claude-transfer status.',
    badRepoOption: (value: string): string => `No entiendo --repo «${value}».`,
    badRepoOptionHint: 'Usa --repo <ruta-origen> o --repo <ruta-origen>=<ruta-destino> (rutas absolutas).',
    dstNotCreatable: (dir: string): string => `no puedo crear ${dir}`,
    dstIsFile: 'la ruta destino es un archivo',
    dstNotEmpty: 'ya existe una carpeta con otro contenido que no es este repo',
    dstOtherRepo: 'ya existe otro repo (sin commits en común) en esa ruta',
    previewFailed: (detail: string): string => `no pude preparar la copia: ${detail}`,
    worktreeOfOther: 'es un worktree de git: su repo principal también debe sincronizarse a la ruta equivalente para que funcione',
    worktreesNotRepaired: (detail: string): string => `no pude reparar los worktrees de git (${detail}); ejecuta «git worktree repair» en el destino`,
    dstTaken: 'esa ruta ya está asignada a otro repo en esta ejecución',
    dstSkip: (reason: string): string => `ruta destino no válida: ${reason}`,
    relocated: 'con reubicación: reescribo las rutas en sesiones y memoria',
    homeDiffers: 'el HOME difiere: reescribo las rutas en sesiones y memoria',
    upToDate: 'ya está al día',
    divergentCode: 'el destino tiene trabajo que el origen no tiene (o cambió desde la última sincronización)',
    divergentSessions: (n: number): string => `${n} ${n === 1 ? 'sesión divergente' : 'sesiones divergentes'} (se continuaron en el destino)`,
    sessionsSkipped: (n: number): string => `${n} ${n === 1 ? 'sesión divergente saltada' : 'sesiones divergentes saltadas'}; usa --force para sobrescribirlas con backup`,
    activeSession: 'posible sesión activa en el origen; lo copiado puede quedar incompleto',
    envFiles: 'se copiarán archivos de entorno con secretos (.env*)',
    longEncoded: (n: number): string =>
      `el nombre codificado del proyecto tiene ${n} caracteres; Claude Code podría truncarlo con un hash. Verifica con claude --resume`,
    invalidLines: (n: number): string => `${n} ${n === 1 ? 'línea de sesión no es JSON válido' : 'líneas de sesión no son JSON válido'}; se copian sin cambios`,
    invalidFiles: (files: string[]): string => `no pude leer como JSON: ${files.join(', ')}; se copian sin cambios`,
    detail: (code: string, sessions: number, memory: number): string =>
      [`código: ${code}`, sessions > 0 ? `${sessions} ${sessions === 1 ? 'archivo de sesión' : 'archivos de sesión'}` : null, memory > 0 ? `${memory} de memoria` : null]
        .filter((part) => part !== null)
        .join(' · '),
    versionDiffers: (src: string, dst: string): string =>
      `Claude Code difiere: origen ${src}, destino ${dst}. Si las sesiones no aparecen en --resume, actualiza uno de los dos.`,
    forcePrompt: 'Estos repos divergen del origen. ¿Cuáles sobrescribo? (hago backup de todo lo que cambie)',
    copying: (name: string): string => `Copiando ${name}…`,
    staging: (name: string): string => `Preparando sesiones de ${name}…`,
    resumeHint: (dstPath: string): string => `Para continuar una sesión: cd "${dstPath}" && claude --resume`,
    summary: (done: number, skipped: number): string => `Repos copiados: ${done}. Saltados: ${skipped}.`,
    trustNote: 'Claude Code te pedirá confiar en cada carpeta la primera vez que la abras aquí.',
  },

  deps: {
    selectPrompt: '¿Reinstalo dependencias en…?',
    label: (repo: string, command: string): string => `${repo} — ${command}`,
    missingManager: (repo: string, manager: string): string => `${repo}: instala ${manager} para reinstalar sus dependencias (hay un lockfile de ${manager}).`,
    requirementsOnly: (repo: string): string => `${repo}: tiene requirements.txt; no creo un entorno virtual automáticamente. Créalo e instala a mano.`,
    ignoredLockfiles: (repo: string, files: string[]): string => `${repo}: ignoro ${files.join(', ')} para no mezclar gestores en el mismo entorno.`,
    skippedYes: (n: number): string => `${n} ${n === 1 ? 'repo tiene' : 'repos tienen'} dependencias por reinstalar; no lo hice porque usaste --yes. Agrega --deps para hacerlo.`,
    running: (repo: string, command: string): string => `Reinstalando ${repo}: ${command}`,
    ok: (repo: string): string => `${repo}: dependencias listas`,
    failed: (repo: string, command: string, detail: string): string => `${repo}: falló «${command}»${detail ? `\n${detail}` : ''}`,
    failures: (n: number): string => `${n} ${n === 1 ? 'reinstalación falló' : 'reinstalaciones fallaron'}; el resto siguió. El código ya quedó copiado.`,
    summary: (done: number, failed: number): string => `Dependencias reinstaladas: ${done}. Con error: ${failed}.`,
  },

  status: {
    connecting: (alias: string): string => `Conectando con ${alias}…`,
    reading: 'Leyendo el inventario del origen y del destino…',
    comparing: 'Comparando los repos con el origen…',
    done: 'Comparación lista',
    header: (alias: string, srcHome: string, dstHome: string): string =>
      `Estado: origen ${alias} (${srcHome}) → esta máquina (${dstHome})`,
    versionDiffer: (src: string, dst: string): string =>
      `Claude Code difiere: origen ${src}, destino ${dst}. El formato interno puede cambiar entre versiones.`,
    noChanges: 'sin diferencias',
    equalCount: (n: number): string => `${n} sin diferencias`,
    sections: { skills: 'Skills', plugins: 'Plugins', config: 'Configuración', repos: 'Codebases' },
    empty: 'nada que comparar',
    skill: { new: 'nueva', outdated: 'desactualizada', equal: 'igual', 'only-dest': 'solo en destino' },
    file: { new: 'nuevo', different: 'distinto', equal: 'igual' },
    marketplaceMissing: 'falta el marketplace',
    plugin: {
      'not-installed': 'no instalado',
      version: (src: string | null, dst: string | null): string => `versión distinta (origen ${src ?? '?'}, destino ${dst ?? '?'})`,
      enablement: (srcEnabled: boolean): string => `habilitado distinto (origen: ${srcEnabled ? 'habilitado' : 'deshabilitado'})`,
      equal: 'igual',
    },
    pluginsUnrecognized:
      'No reconocí el formato de installed_plugins.json: el estado de los plugins puede estar incompleto.',
    settingsKeys: (keys: string[]): string => `claves distintas: ${keys.join(', ')}`,
    mcpMissing: 'falta en el destino',
    mcpLabel: (name: string): string => `MCP ${name}`,
    repo: { missing: 'no existe en destino', updated: 'actualizado', outdated: 'desactualizado', divergent: '⚠ divergente' },
    repoDetails: {
      sessionsMissing: (n: number): string => `${n} ${n === 1 ? 'sesión falta' : 'sesiones faltan'}`,
      sessionsOutdated: (n: number): string => `${n} ${n === 1 ? 'sesión atrasada' : 'sesiones atrasadas'}`,
      sessionsAhead: (n: number): string => `${n} ${n === 1 ? 'sesión avanzó' : 'sesiones avanzaron'} en el destino`,
      memoryMissing: (n: number): string => `${n} ${n === 1 ? 'archivo de memoria falta' : 'archivos de memoria faltan'}`,
      memoryDifferent: (n: number): string => `${n} ${n === 1 ? 'archivo de memoria distinto' : 'archivos de memoria distintos'}`,
      uncommitted: 'con cambios sin commitear en el origen',
    },
    columns: { name: 'Nombre', state: 'Estado', detail: 'Detalle' },
    footer: 'Solo lectura: no escribí nada. Usa claude-transfer sync <skills|plugins|config|repos> para aplicar.',
  },

  init: {
    intro: 'Primera vez por aquí: vamos a configurar la conexión',
    explain: [
      'Voy a conectarme por SSH a la máquina que tiene tu Claude Code completo (el origen).',
      'Reviso que tenga lo necesario, hago un inventario de prueba y guardo la conexión.',
      'No instalo nada en el origen ni copio nada todavía.',
    ],
    existing: (alias: string): string => `Ya hay una configuración (origen por defecto: ${alias}). Puedes actualizarla o agregar otro origen.`,
    askHost: 'Host o IP del origen',
    hostPlaceholder: 'mi-laptop.local',
    hostRequired: 'Escribe un host o una IP.',
    hostInvalid: 'El host solo puede llevar letras, números, puntos, guiones y dos puntos, y no puede empezar con guion.',
    askUser: 'Usuario en el origen',
    userInvalid: 'El usuario solo puede llevar letras, números, puntos, guiones y guion bajo, y no puede empezar con guion.',
    askPort: 'Puerto SSH',
    portInvalid: 'El puerto debe ser un número entre 1 y 65535.',
    askAlias: 'Nombre para este origen',
    aliasInvalid: 'El nombre solo puede llevar letras, números, puntos, guiones y guion bajo.',
    resolving: (host: string): string => `Resolviendo ${host}…`,
    resolved: (host: string): string => `${host} responde en la red.`,
    resolveFailed: (host: string): string => `No pude resolver «${host}».`,
    resolveMdnsTip:
      'Los nombres .local usan mDNS. Instala o activa avahi-daemon y libnss-mdns (sudo apt install -y avahi-daemon libnss-mdns), o usa la IP del origen (hostname -I allá).',
    resolveAliasTip: 'Si es un alias de ~/.ssh/config, SSH todavía puede conectarse.',
    resolveChoice: {
      prompt: '¿Qué hacemos?',
      tryAnyway: 'Intentar conectar de todos modos',
      changeHost: 'Escribir otro host',
      cancel: 'Cancelar',
    },
    testing: 'Probando la conexión SSH…',
    connected: 'Conexión SSH lista.',
    serverDown: {
      title: 'El origen no acepta conexiones SSH',
      explain: 'Ejecuta esto en el origen (ahí, no aquí):',
      commands: [
        'sudo apt install -y openssh-server rsync git python3',
        'sudo systemctl enable --now ssh',
        'hostname -I    # para ver la IP',
      ],
      retry: 'Listo, reintentar',
      cancel: 'Cancelar',
      prompt: 'Cuando termines…',
    },
    timeoutTip: 'La conexión tardó demasiado. Revisa que ambos equipos estén en la misma red y que el firewall del origen permita el puerto SSH.',
    dnsTip: 'SSH no pudo resolver el nombre del host.',
    dnsTipHint: 'Revisa la ortografía o usa la IP del origen.',
    denied: {
      explain: 'El origen no aceptó mi llave. Puedo copiarla: te pedirá la contraseña del origen una sola vez.',
      noKey: (path: string): string => `No encuentro la llave ${path}. La creo con ssh-keygen (te preguntará una frase de paso; puede ir vacía).`,
      createKey: '¿Creo la llave ahora?',
      copyKey: '¿Copio la llave al origen con ssh-copy-id?',
      stillDenied: 'Copié la llave pero el origen sigue rechazándola.',
      stillDeniedHint: 'Revisa en el origen los permisos de ~/.ssh (700) y de authorized_keys (600), y que PasswordAuthentication o PubkeyAuthentication estén activos.',
      keygenFailed: 'ssh-keygen no terminó bien.',
      keygenFailedHint: 'Crea la llave a mano con ssh-keygen -t ed25519 y vuelve a ejecutar claude-transfer init.',
      copyFailed: 'ssh-copy-id no terminó bien.',
      copyFailedHint: 'Revisa la contraseña del origen o ejecuta ssh-copy-id a mano, y vuelve a ejecutar claude-transfer init.',
    },
    hostKey: {
      unknown: 'Es la primera vez que me conecto a este equipo. SSH te va a pedir confirmar su huella.',
      changed: 'La huella SSH del origen cambió desde la última vez. Por seguridad no sigo.',
      changedHint: 'Si reinstalaste el origen, borra la línea vieja con ssh-keygen -R <host> y vuelve a intentar. Si no, alguien podría estar suplantándolo.',
      failed: 'No se pudo confirmar la huella del origen.',
      failedHint: 'Conéctate una vez a mano con ssh <usuario>@<host>, acepta la huella y vuelve a intentar.',
    },
    unknownSsh: (detail: string): string => `SSH falló: ${detail}`,
    unknownSshHint: 'Prueba ssh <usuario>@<host> a mano para ver el error completo y vuelve a intentar.',
    requirements: {
      checking: 'Verificando requisitos del origen…',
      ok: 'El origen tiene rsync, git y python3.',
      missing: (names: string[]): string => `Al origen le falta: ${names.join(', ')}.`,
      installTip: (cmd: string): string => `Instálalo en el origen con:\n${cmd}`,
      localRsync: 'Aquí (el destino) no encuentro rsync. Instálalo con: sudo apt install -y rsync',
      retry: 'Listo, reintentar',
      cancel: 'Cancelar',
      prompt: 'Cuando termines…',
    },
    inventory: {
      running: 'Haciendo el inventario del origen…',
      found: (skills: number, plugins: number, projects: number): string =>
        `Encontré ${skills} ${skills === 1 ? 'skill' : 'skills'}, ${plugins} ${plugins === 1 ? 'plugin' : 'plugins'}, ${projects} ${projects === 1 ? 'proyecto' : 'proyectos'}.`,
    },
    saved: (file: string): string => `Configuración guardada en ${file}`,
    nextSteps: 'Siguiente paso: claude-transfer status (solo lee, no escribe nada).',
    outro: 'Conexión lista',
  },
} as const;
