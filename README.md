# Osky Project Planning

Debate de planeación de proyectos entre modelos de IA de frontera. De dos a diez
participantes construyen y revisan un mismo `plan.md` por turnos rotativos; un modelo
distinto consolida al cierre como candidato revisable; un sustituto cubre el turno de un
modelo que falla. El diseño está en `nuevo_plan_claude.md`.

## Modelos y proveedores

Cada participante es un modelo del catálogo de frontera más una **vía de acceso**:

| Vía | Cómo se usa | Herramientas |
|---|---|---|
| CLI con login | Claude Code (suscripción Claude) o Codex (suscripción ChatGPT) | Edita el plan con sus herramientas; búsqueda web, carpetas de contexto e imágenes propias del CLI |
| CLI con clave | Claude Code, Codex o Gemini CLI con clave de API | Igual que arriba, facturado a la API |
| API | Anthropic (SDK oficial), OpenAI, Google, xAI, Moonshot, DeepSeek, Alibaba, Z.ai, OpenRouter, DigitalOcean | Recibe el plan en el mensaje y lo devuelve completo; antes investiga con las herramientas de la app |
| API sin herramientas | Replicate | Solo el mensaje: no consulta archivos ni la web |

### Herramientas de los modelos

Los modelos por API (todas las vías salvo Replicate) usan herramientas que ejecuta la app:

| Herramienta | Qué hace |
|---|---|
| `listar_archivos`, `buscar_texto` | Recorren el workspace y las carpetas de contexto |
| `leer_archivo` | Texto con números de línea, PDF y Word como texto, imágenes (PNG, JPEG, GIF, WebP) para que el modelo las vea |
| `descomprimir` | Extrae .zip, .tar, .tar.gz, .tgz y .gz dentro de `.debate/extraidos/` del workspace |
| `buscar_web` | Busca en internet con el buscador elegido en Ajustes |
| `leer_url` | Abre páginas, PDF e imágenes públicas (bloquea direcciones locales y privadas) |

Solo leen dentro del workspace y de las carpetas de contexto, y nunca el estado del debate
(`debate.json`, `.debate/`, `.git`), que revelaría qué modelo es cada participante. La
búsqueda web usa, en modo automático, Brave Search o Tavily si hay clave y si no Google
Search a través de Gemini con la misma `GEMINI_API_KEY`. La API de Anthropic conserva su
búsqueda web propia; OpenRouter usa su plugin web si la app no tiene buscador.

Los CLIs ya traen archivos, web e imágenes. La app les añade por MCP lo que les falta:
`descomprimir` y `leer_documento` (PDF y Word como texto). Claude Code las recibe con
`--mcp-config`, Codex con `-c mcp_servers.osky…` y aprobación previa, y Gemini CLI con
`.gemini/settings.json` en el workspace (excluido de git) y la carpeta marcada como confiable.

Catálogo (solo topes de gama, actualizado el 23-dic-2026): Claude Fable 5.2, Claude Opus 5.6,
GPT-6.3 Astra, Gemini 4 Carbon, Grok 4.7, Kimi K3.1 Pro, DeepSeek V4 Pro, Qwen4 Max y GLM-5.4.
Siguen como generación anterior Gemini 3.1 Pro (única vía por Replicate), y Qwen3.8 Max y
GLM-5.3 (únicas versiones en DigitalOcean). Cada uno lista sus vías disponibles
(`osky-planning models`). En la app hay además "Otro modelo" para escribir un id a mano cuando
salga un modelo nuevo.

Cuando un modelo tiene sucesor sale del catálogo, y los ajustes guardados que lo usan pasan
solos al sucesor por la misma vía (Fable 5.1 → 5.2, Opus 5.5 → 5.6, GPT-6 Astra → GPT-6.3
Astra, Gemini 4 Argon → Gemini 4 Carbon, Kimi K3 → K3.1 Pro). Los debates ya creados conservan
el modelo con el que empezaron.

Notas de acceso:
- Gemini CLI ya no acepta login de cuentas personales de Google desde el 18-jun-2026; se usa
  con `GEMINI_API_KEY`. La app también lee la clave de `~/.gemini/.env`.
- La app necesita Gemini CLI 0.60.0 o posterior (`npm install -g @google/gemini-cli@latest`)
  y Codex CLI 0.177.1 o posterior para GPT-6.3 Astra (`npm install -g @openai/codex@latest`);
  Ajustes marca las versiones anteriores como desactualizadas.
- Gemini 4 Carbon consolida por defecto vía la API oficial de Google con la misma
  `GEMINI_API_KEY`. Google retiró Gemini 4 Argon el 15-dic-2026 y redirige sus llamadas a
  Carbon. Carbon también funciona en Gemini CLI (probado el 23-dic-2026 con la 0.74.1).
- Claude Fable 5.2 en Claude Code con login: en Pro solo con créditos de uso; en Max y Team,
  con un límite semanal propio de Fable.
- Codex con clave usa `CODEX_API_KEY` solo para `codex exec`; no toca el login guardado.
- Usar CLIs de suscripción desde una app propia puede chocar con los términos de consumo de
  cada proveedor; revísalos antes de distribuir.

Las claves se guardan en `secrets.env` dentro de la carpeta de configuración, con permisos
solo para el usuario: `~/.config/osky-project-planning` en Linux,
`~/Library/Application Support/osky-project-planning` en macOS y
`%APPDATA%\osky-project-planning` en Windows. La configuración de la versión anterior
(`~/.config/osky-debate`) se migra sola.

## App de escritorio

```bash
pnpm dev            # ventana en modo desarrollo con recarga
pnpm build:app      # compila a out/ (main, preload y renderer)
pnpm dist           # Linux: AppImage y .deb en release/
pnpm dist:mac       # macOS: .dmg y .zip (ejecutar en una Mac)
pnpm dist:win       # Windows: instalador NSIS (ejecutar en Windows)
```

La ventana tiene tres zonas: debates a la izquierda, plan en vivo al centro (con diff
por turno y diff del candidato de consolidación) y debate a la derecha (turnos con acta,
streaming del turno en curso). Arriba están los participantes en orden de palabra y los
controles de turno; abajo la caja para observaciones, respuestas a preguntas bloqueantes y
decisiones. **Ajustes** tiene dos pestañas: modelos por defecto (participantes,
consolidador, alterno, sustituto) y proveedores y claves (estado de cada CLI, inicio de
sesión en una terminal, guardar, probar y borrar claves).

Instalación en Linux: `sudo dpkg -i release/*.deb`, o sin root `scripts/install-user.sh`,
que copia el AppImage a `~/Applications`, crea la entrada del menú y retira la instalación
anterior con el nombre viejo. La app detecta los CLIs aunque el menú del escritorio no
herede el PATH de la terminal (`~/.local/bin`, NVM, Homebrew en macOS, npm global en
Windows).

Nota: si lanzas Electron desde una terminal integrada de VS Code, esa terminal define
`ELECTRON_RUN_AS_NODE=1` y Electron arranca como Node puro. Usa una terminal normal o
`env -u ELECTRON_RUN_AS_NODE pnpm dev`.

## Versiones y releases

Las versiones usan el formato `AAAA.M.D.N`: fecha de la compilación y número de compilación
del día. `2026.10.2.1` es la primera del 2 de octubre de 2026.

```bash
pnpm release                # etiqueta la siguiente compilación de hoy y la empuja
pnpm release 2026.10.2.3    # versión explícita
```

Al empujar la etiqueta `vAAAA.M.D.N`, GitHub Actions (`.github/workflows/release.yml`)
compila en Linux, macOS y Windows, corre las pruebas en los tres sistemas y publica un
Release con AppImage, `.deb`, `.dmg` para Apple Silicon e Intel, y el instalador `.exe`.
Por ahora macOS lleva firma ad-hoc sin notarizar y Windows va sin firma; las notas del
release explican cómo abrirlos la primera vez.

También se puede compilar cada sistema en su propio equipo. Desde Actions, el workflow
Release se lanza a mano con la versión y los sistemas que deben compilarse ahí (por
ejemplo solo `windows`); después, en cada equipo:

```bash
scripts/build-local.sh 2026.10.19.1              # compila este sistema y lo sube al Release
scripts/build-local.sh 2026.10.19.1 --sin-subir  # solo compila, deja todo en release/
```

## Requisitos

- Node 22+, pnpm y git.
- Los CLIs que vayas a usar (`claude`, `codex`, `gemini`) y las claves de las APIs elegidas.

```bash
pnpm install
pnpm test          # suite con participantes simulados, sin cuota
pnpm typecheck
```

## Uso

```bash
alias debate='node_modules/.bin/tsx src/cli/index.ts'   # o pnpm build && ./bin/osky-planning.js

debate models                      # catálogo y vías, con estado de claves
debate providers                   # proveedores y claves configuradas
debate key OPENROUTER_API_KEY      # guarda una clave (la lee de stdin)

# Crear un debate (sorteo del orden; --start B fija quién abre)
debate new "Mi proyecto" --brief-file peticion.md --rounds 3 --decision "Todo en español"
debate new "Mi proyecto" --brief "..." -m claude-fable-5.2@anthropic:api gpt-6.3-astra@codex:cli-login grok-4.7@openrouter:api
debate new "Mi proyecto" --brief "..." --cycle-order alternate   # alterna quién abre cada ciclo
debate new "Prueba" --brief "..." --fake --participants 3 --run      # simulado, sin cuota

# Fase inicial y ciclos
debate run  <workspace>            # ejecuta turnos hasta que haga falta el usuario
debate next <workspace>            # un turno (con reintento y sustituto automático)
debate say  "observación" -w <workspace> --run   # abre un ciclo de dos respuestas
debate say  "respuesta" -w <workspace>           # responde una pregunta bloqueante
debate decide "restricción" -w <workspace>
debate status <workspace>
debate acta 3 -w <workspace>
debate retry <workspace> · debate skip <workspace>

# Cierre
debate finalize <workspace>
debate consolidate <workspace> [--alt]   # candidato en plan.candidate.md + diff
debate accept <workspace> · debate discard <workspace>
```

## Workspace de un debate

```
~/debates/AAAA-MM-DD-slug/
  plan.md              versión oficial en HEAD; borrador durante un turno
  plan.candidate.md    salida de la consolidación hasta aceptar o descartar
  brief.md             petición y aclaraciones del usuario
  decisions.md         decisiones del usuario
  debate.md            transcripción: actas, observaciones, consolidación
  CLAUDE.md AGENTS.md GEMINI.md   reglas generadas por CLI
  debate.json          estado del motor (ignorado por git)
  .debate/             schema del acta y logs JSONL crudos por intento
  .git/                una revisión por turno publicado
```

## Garantías del motor

- Turnos estrictamente secuenciales; un turno solo se publica si el modelo efectivo es el
  autorizado, el acta valida contra el schema, solo cambió `plan.md`, el Markdown conserva
  la plantilla y partió de la versión vigente. Si algo falla, `git` restaura el plan.
- Fallo → un reintento con el mismo modelo → el sustituto configurado (Kimi K3.1 Pro por defecto) cubre el turno, marcado como
  sustituto; el modelo original vuelve en su siguiente turno.
- Pregunta bloqueante → el turno se pausa; la respuesta del usuario lo continúa en la
  misma sesión sin consumir intervención.
- La consolidación nunca toca el plan aprobado: produce un candidato con diff y solo
  `accept` lo publica.
- Las listas del acta pueden ir vacías: no se exigen rechazos. El acta incluye `fuentes`.
- Ciclos de observación: por defecto empieza quien no habló último, así nadie habla dos
  veces seguidas (`--cycle-order global`). Con `alternate` se alterna quién abre cada ciclo.
- Un turno saltado marca el debate como abreviado en el estado y en el resumen.
- Un lock por workspace impide que dos procesos ejecuten turnos a la vez; un lock huérfano
  se recupera solo.
- Cada intento guarda el prompt exacto que recibió el modelo en `.debate/turns/*.prompt.md`.

## Estructura del código

```
src/core/types.ts       tipos del estado, turnos, acta, eventos
src/core/schema.ts      JSON Schema del acta + validación (ajv) + render
src/core/prompts.ts     protocolo, anexos por CLI, paquete del turno, consolidación
src/core/engine.ts      máquina de estados, validaciones, publicación, git
src/core/git.ts         helpers de git
src/core/providers.ts   proveedores: CLIs y APIs, claves, URLs
src/core/catalog.ts     catálogo de modelos frontera y sus vías
src/core/secrets.ts     secrets.env por sistema operativo
src/core/adapters/      claude, codex, gemini (CLIs), anthropic (SDK), openai-compat, replicate, fake
src/core/config.ts      configuración y registro de adaptadores
src/cli/index.ts        comandos de terminal
app/main/               proceso principal de Electron: IPC, ajustes, login, PATH, vigilancia de plan.md
app/preload/            puente seguro (contextBridge)
app/renderer/           React: TopBar, Sidebar, PlanPanel, DebatePanel, NewDebateModal, SettingsModal, ModelPicker
test/                   motor (FakeAdapter), proveedores y adaptadores HTTP simulados
```
