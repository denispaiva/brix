# Brix Catalog Review and VCX Fit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Revisar el catálogo completo y observado de Brix, comparar alternativas y producir recomendaciones verificables para VCX y para consumidores particulares, sin convertir una recomendación en adopción automática.

**Architecture:** La revisión vive en el contexto propietario de VCX y toma una revisión inmutable de Brix como entrada. Separa inventario, evidencia por capacidad, encaje por consumidor, alternativas y decisión humana; Brix solo recibe cambios de producto cuando una recomendación posterior los autorice. El primer ciclo es deliberadamente manual y reproducible; la automatización de deriva se agrega únicamente después de validar que el modelo de datos sobrevivió una revisión completa.

**Tech Stack:** Node.js 24, CLI pública de Brix, Git, Markdown y JSON; scripts de validación de VCX sin dependencias nuevas.

**Spec:** `README.md`, `docs/commands.md`, `docs/idea-intake.md`, `docs/reference-architecture.md`, y las fuentes de VCX `docs/architecture/interoperability.md` y `docs/architecture/responsibility-matrix.md`.

## Global Constraints

- Fijar el SHA de Brix evaluado. La línea base observada al preparar este plan fue `1eedd1c7a033accb462bd3341441ea99ac29e3f9`; `origin/main` estaba en `591c25f4aed01f0f68f25f1f7a59c9b21959bd66` y no contiene todavía todo `image-intake`.
- Mantener evaluaciones reales, evidencia de consumidores y decisiones de adopción en VCX o en el proyecto propietario; no agregarlas al producto Brix.
- No inferir rutas, portfolios, drivers, instalaciones ni consumidores. Cada piloto recibe repositorio, revisión, configuración, permisos y autoridad explícitos.
- Separar estado de implementación (`implemented`, `documented_target`, `historical`), ciclo de vida (`active`, `candidate`, `deprecated`) y estado de evaluación/adopción. Documentación o tests verdes no demuestran utilidad ni adopción.
- Evaluar cada capacidad por resultados observables y contraejemplos. Un score agregado es secundario y nunca compensa un bloqueo de seguridad, autoridad, fidelidad o recuperación.
- Brix conserva contratos y lógica reusable. Blends conserva método y coordinación; Cellar conserva y conduce el estado; cada proyecto conserva sus adaptadores y evidencia particular.
- Toda alternativa externa se evalúa con revisión/versionado fijados, licencia, mantenimiento, privacidad, costo total y salida. No agregar dependencias para completar una tabla.
- La decisión humana identifica capacidad, revisión, consumidor, alcance y estado (`adopt`, `pilot`, `improve`, `defer`, `replace` o `retire`).
- Referenciar evaluaciones previas solo cuando exista un artefacto durable en el contexto propietario, con ruta y revisión verificables. Una conversación o artefacto temporal no se convierte en segunda fuente en Brix.
- El piloto selecciona capacidades por evidencia de uso existente, no por variedad teórica. Código, documentación, tests y fixtures demuestran implementación o controles, pero no cuentan por sí solos como uso.
- Evidencia de uso admisible: salidas consumidas, commits o PR vinculados, decisiones posteriores, reportes de sesión, manifiestos, incidentes, reintentos, abandono, repetición, atención o costo observado. Toda lectura respeta el ámbito y la privacidad del contexto propietario.
- Si existe una nota previa, reproducirla únicamente con su misma escala, agregación y evidencia. Si no existe, registrar gates y dimensiones sin fabricar una nota. Una proyección se etiqueta como tal; solo evidencia posterior a un cambio puede elevar una nota observada.
- No modificar Salmanazar ni Teyst como parte de la evaluación general. Cualquier piloto en esos productos requiere alcance y autorización separados.

## Review Focus

- **Deriva entre catálogo declarado e implementación:** una ruta CLI, skill o contrato público agregado, retirado o renombrado debe aparecer como diferencia explícita, no incorporarse silenciosamente.
- **Falso encaje transversal:** una capacidad útil en un proyecto no se promueve a VCX sin demostrar al menos dos consumidores o una obligación transversal verificable.
- **Dependencias implícitas del consumidor:** rutas, credenciales, portfolios, drivers y backends faltantes deben producir diagnóstico, no descubrimiento automático.
- **Éxito técnico sin valor de uso o inflación de nota:** tests verdes, pesos modificados, evidencia adversa omitida o mejoras todavía no ejecutadas no justifican una nota mayor ni adopción.
- **Fallo o resultado parcial:** cada piloto debe verificar timeout, reintento o no reintento, idempotencia, estado intermedio y recuperación según sus efectos.

---

## Catálogo inicial a verificar

Este listado es una hipótesis de alcance obtenida del árbol actual; Task 1 produce la fuente observada y resuelve cualquier diferencia.

| Grupo | Capacidad | Estado inicial observado |
|---|---|---|
| CLI | `image intake` | implementada en el `HEAD` actual |
| CLI | `tool score evaluate/decide` | implementada |
| CLI | `idea` como generador de `SPEC.md` | implementada; el nombre colisiona con la interfaz objetivo de ingreso de ideas |
| CLI | `graduate` | implementada |
| CLI | `ci` | implementada |
| CLI | `finops validate` | implementada |
| CLI | `seed run/validate/clean/list` | implementada mediante drivers explícitos |
| Skill | `brix-image-intake` | implementada en el `HEAD` actual; ligada al contrato CLI |
| Skill | `brix-killer-questions` | procedimiento implementado; ciclo de vida candidato |
| Skill | `brix-llm-council` | procedimiento implementado; no equivale a un comando público implementado |
| Objetivo | preparación de propuestas `brix idea` / `/idea` | documentada, no implementada con esa semántica |
| Objetivo | `brix council` / `/council` por archivo | documentada, no implementada como CLI pública |
| Objetivo | arquitectura de referencia y base de costos | documentada, interfaz ejecutable no demostrada |

## Resultado por capacidad y consumidor

Cada ficha debe terminar con una recomendación primaria por par capacidad/consumidor pertinente y, si corresponde, una alternativa. Una síntesis de producto puede resumirlas, pero no reemplazarlas ni forzar una recomendación única cuando el encaje difiere:

- `keep`: mantener sin cambio material.
- `improve_brix`: corregir o ampliar el contrato reusable en Brix.
- `adapter_in_consumer`: conservar el núcleo y construir configuración o driver en el consumidor.
- `pilot`: ejecutar un piloto acotado antes de decidir.
- `replace`: preferir una alternativa evaluada.
- `defer`: no avanzar hasta que se cumpla un disparador observable.
- `retire`: retirar con compatibilidad y migración explícitas.
- `no_fit`: no corresponde a ese consumidor.

## Piloto de mejora basado en evidencia de uso

El piloto no tiene un conjunto fijado de antemano. Task 1 releva evidencia de uso y elige hasta tres capacidades que permitan aprender dónde Brix produjo valor, fricción o una decisión real. La selección busca una capacidad determinista, una de integración o drivers y una generativa solo si cada clase tiene evidencia suficiente; no se fuerza diversidad a costa de inventar uso.

Una capacidad es elegible cuando tiene, como mínimo:

1. una salida que haya sido consumida o usada para continuar trabajo;
2. una consecuencia observable —decisión, cambio, repetición, corrección, abandono o costo— vinculable a esa salida;
3. revisión de Brix y contexto consumidor identificables;
4. acceso autorizado a evidencia suficiente para reconstruir el caso sin exponer datos sensibles.

Para cada capacidad elegida, el piloto produce:

- nota actual reproducida y sus descuentos concretos solo cuando exista una rúbrica previa reproducible; en otro caso, baseline por gates y dimensiones;
- secuencia `entrada → ejecución → salida → consumo → resultado`;
- fricciones y contraejemplos observados, no solo imaginados;
- una alternativa simple, una mejora interna y, si existe, una alternativa externa real;
- mapa `defecto → cambio propuesto → evidencia necesaria → mejora máxima justificable`, expresada en la escala previa cuando exista;
- recomendación de mejora y un experimento mínimo para demostrarla;
- nota posterior únicamente si el experimento se ejecuta con evidencia comparable.

`brix-image-intake` no calibra la plantilla hasta que su evaluación de sesión sea materializada en una ruta propietaria durable y revisable. `brix-killer-questions` tampoco entra al piloto por casos ficticios salvo que Task 1 encuentre usos reales posteriores. Los fixtures quedan reservados para reproducir un defecto observado o verificar una corrección.

### Coordenadas explícitas de esta ejecución piloto

- Producto evaluado: `https://github.com/denispaiva/brix`, revisión `1eedd1c7a033accb462bd3341441ea99ac29e3f9`. El workspace fuente observado al iniciar fue `/Users/denis/conductor/workspaces/brix/jakarta`; no se reutiliza como checkout limpio después de que su rama avance.
- Contexto propietario: `https://github.com/denispaiva/vcx`, base observada al iniciar `c9310cac859e1e42ea3f5fbd1cad458838308155`. El workspace de salida fue `/Users/denis/conductor/workspaces/vcx/islamabad`; que su `HEAD` avance al versionar resultados es esperado y no redefine la base capturada.
- `BRIX_ROOT` apunta a un worktree detached, limpio y descartable creado explícitamente en `.context/tmp` desde la revisión fijada; nunca al workspace mutable anterior. `VCX_ROOT` apunta al workspace de salida y registra su base antes de escribir.
- Los comandos usan `git -C "$BRIX_ROOT"` o `git -C "$VCX_ROOT"`; ambas rutas se proporcionan de forma explícita y se validan contra URL y revisión/base. Ningún paso busca repositorios hermanos. Una repetición crea un `BRIX_ROOT` nuevo y una rama de salida nueva o aborta; no mezcla artefactos del ciclo anterior.
- La captura de `image-intake` disponible al inicio era una referencia de sesión, no un reporte durable en VCX. Por eso este piloto solo la registra como gap; no importa su conclusión ni sus disparadores al producto.

### Task 1: Congelar revisión y construir el inventario observado

**Files:**
- Create in the VCX evaluation workspace: `docs/tooling/brix-catalog/catalog.json`
- Create in the VCX evaluation workspace: `docs/tooling/brix-catalog/inventory-report.md`
- Read: `README.md`, `packages/cli/bin/brix.js`, `packages/cli/package.json`, `.agents/skills/*/SKILL.md`, `docs/commands.md`, `docs/idea-intake.md`, `docs/reference-architecture.md`

**Interfaces:**
- Consumes: un clon limpio de Brix y los SHAs explícitos de `HEAD` y `origin/main`.
- Produces: `CatalogEntry[]`, donde cada entrada declara `id`, `kind`, `implementationStatus`, `lifecycleStatus`, `evaluationStatus`, `adoptionStatus`, `sourcePaths`, `publicEntryPoints`, `owner`, `revision`, `evidenceRefs`, `usageEvidenceRefs` y `usageEvidenceStrength`.

- [ ] **Step 1: Registrar precondiciones**

  Crear `BRIX_ROOT` como worktree detached limpio en la revisión fijada. Ejecutar los comandos con `git -C "$BRIX_ROOT"` y registrar también `git -C "$VCX_ROOT" rev-parse HEAD`, URL remota y ruta de ambos checkouts. Abortará antes de escribir si Brix no está exactamente en la revisión o no está limpio, si VCX no está en la base declarada al comienzo del ciclo o si su árbol ya contiene cambios. En una auditoría posterior se valida el commit de salida, no se exige que el workspace siga en la base inicial.

- [ ] **Step 2: Enumerar las superficies públicas observables**

  Derivar comandos del router `packages/cli/bin/brix.js`, skills de `.agents/skills/*/SKILL.md`, esquemas y drivers públicos de los directorios empaquetados. No usar el README como única fuente.

- [ ] **Step 3: Clasificar estado sin inferencias**

  Asignar por separado implementación, ciclo de vida, evaluación y adopción; registrar contradicciones entre código, paquete y documentación sin colapsarlas en una sola etiqueta.

- [ ] **Step 4: Verificar completitud del inventario**

  Comparar cada ruta CLI, skill, schema, driver y entry point público observado contra `catalog.json`. El chequeo falla ante entradas faltantes, IDs duplicados, superficies públicas omitidas o archivos fuente inexistentes.

- [ ] **Step 5: Relevar evidencia de uso en contextos propietarios**

  Buscar solo en repositorios, reportes, sesiones y registros autorizados. Registrar salida consumida, consecuencia, revisión, consumidor y limitaciones; marcar `none` cuando solo existan docs, tests o fixtures.

- [ ] **Step 6: Seleccionar el conjunto piloto**

  Ordenar por fuerza de evidencia y oportunidad de mejora. Elegir hasta tres capacidades que cumplan los cuatro criterios del piloto; si solo una o dos califican, reducir el conjunto en vez de completar cupos con evidencia sintética.

- [ ] **Step 7: Commit del snapshot en VCX**

  Commit solo del inventario y reporte, sin cambios en Brix ni decisiones de adopción.

### Task 2: Definir perfiles de consumidores y fronteras de propiedad

**Files:**
- Create in VCX: `docs/tooling/brix-catalog/consumer-profiles.json`
- Create in VCX: `docs/tooling/brix-catalog/fit-rubric.md`
- Read in VCX: `docs/architecture/interoperability.md`, `docs/architecture/responsibility-matrix.md`, `docs/decisions/README.md`

**Interfaces:**
- Consumes: `CatalogEntry[]` from Task 1.
- Produces: `ConsumerProfile[]` and one unweighted blocking-gate rubric shared by all reviews.

- [ ] **Step 1: Crear perfiles mínimos**

  Definir `vcx-transversal`, `blends-method`, `cellar-custody`, `cellar-project-conduction` y `project-local`. Un proyecto concreto se agrega solo con dueño, repositorio, revisión, caso de uso y autoridad conocidos.

- [ ] **Step 2: Fijar los gates bloqueantes**

  Gates: dueño correcto; contrato explícito; autoridad y permisos; seguridad/privacidad; resultado verificable; recuperación proporcional; independencia/portabilidad; costo dentro de presupuesto.

- [ ] **Step 3: Fijar dimensiones comparables no bloqueantes**

  Valor para el consumidor, reducción de atención, reutilización, mantenibilidad, calidad de diagnóstico, compatibilidad y costo total. Registrar evidencia y confianza; no sumar dimensiones no comparables en una nota universal.

- [ ] **Step 4: Probar la frontera con tres contraejemplos**

  Verificar que una regla de proceso vaya a Blends, que un adapter de backend permanezca en el proyecto y que un cálculo reusable permanezca en Brix.

- [ ] **Step 5: Commit de perfiles y rúbrica**

  El commit no asigna capacidades a consumidores ni aprueba pilotos.

### Task 3: Crear el paquete de evidencia por capacidad

**Files:**
- Create in VCX: `docs/tooling/brix-catalog/review-template.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/README.md`

**Interfaces:**
- Consumes: una `CatalogEntry`, uno o más `ConsumerProfile` y la rúbrica de Task 2.
- Produces: una ficha reproducible con recomendación condicionada por consumidor.

- [ ] **Step 1: Definir la plantilla**

  Incluir revisión, propósito, entradas, configuración, permisos, efectos, resultados, errores, dependencias, consumidores, evidencia existente, gaps, costo, alternativas, contraejemplos, recomendación y autoridad pendiente.

- [ ] **Step 2: Definir la comparación de alternativas**

  Exigir al menos `status_quo`, `simplify_or_remove`, `improve_brix` y, solo cuando exista candidato real, `external_or_consumer_adapter`. Cada alternativa declara costo de migración y salida.

- [ ] **Step 3: Definir el piloto mínimo**

  Reconstruir primero `entrada → ejecución → salida → consumo → resultado` desde uso existente. Después fijar baseline, defecto observado, métrica, presupuesto, duración, datos no sensibles, rollback y criterio de descarte para comprobar una mejora concreta.

- [ ] **Step 4: Validar la plantilla con evidencia existente**

  Aplicarla a una evaluación previa solo si Task 1 localiza un reporte propietario durable y fija su ruta y revisión. Si no existe, validar la estructura con un fixture marcado como sintético sin emitir recomendación de adopción.

- [ ] **Step 5: Commit de la plantilla**

  No copiar el contenido completo del reporte previo; referenciarlo por revisión y ruta propietaria.

- [ ] **Step 6: Gate de autoridad para cada experimento**

  Antes de ejecutar una invocación nueva, exigir una aprobación humana afirmativa y verificable. El registro incluye `approvalRef` a su fuente durable, aprobador competente, fecha, capacidad y revisión exactas, consumidor, alcance, datos, efectos, presupuesto de tiempo/dinero/invocaciones, destino de outputs, expiración o condición de revisión y rollback. Verificar que la fuente diga explícitamente que autoriza esa corrida y que alcance y presupuesto coincidan; nombrar a la autoridad, el silencio o una aprobación de la rúbrica no pasan el gate. Sin esa referencia válida, producir solo el diseño del experimento.

- [ ] **Step 7: Ejecutar el piloto evidence-first**

  Para cada capacidad seleccionada en Task 1, reproducir una nota solo cuando su rúbrica sea verificable, identificar los descuentos respaldados, formular mejoras y ejecutar como máximo un experimento de mayor valor informativo que haya pasado el Step 6. No modificar la rúbrica ni el producto para obtener una nota favorable.

- [ ] **Step 8: Gate de continuación**

  Una capacidad con evidencia suficiente alcanza para validar o refutar el método; no se amplía alcance para fabricar una segunda. Las olas de inventario pueden continuar para documentar gaps, pero una ola de experimentos solo incluye capacidades elegibles y autorizadas. Si ninguna califica, cerrar el piloto con esa conclusión y revisar el método únicamente si el defecto está en la captura, no en la ausencia real de uso.

### Task 4: Revisar la ola A — núcleo transversal y utilidades acotadas

**Files:**
- Create in VCX: `docs/tooling/brix-catalog/reviews/tool-score.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/finops-validate.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/graduate.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/ci.md`

**Interfaces:**
- Consumes: Task 3 template and explicit consumer profiles.
- Produces: four independent recommendations; none changes an adoption registry.

- [ ] **Step 1: Revisar `tool score`**

  Probar separación cálculo/decisión, procedencia, reemplazo de decisiones, funcionamiento offline y utilidad actual para la matriz VCX. Comparar mantener el motor, simplificar el workflow o usar una alternativa externa real.

- [ ] **Step 2: Revisar `finops validate`**

  Probar ledgers de proyecto y compartidos, doble conteo, fuentes ausentes, providers opcionales y encaje con el método FinOps sin incorporar política de presupuesto al motor.

- [ ] **Step 3: Revisar `graduate`**

  Probar export reproducible desde un fixture, historial y diagnóstico por ruta/remote ausente. Comparar `git subtree split`, `git filter-repo` y no automatizar; justificar cualquier dependencia nueva.

- [ ] **Step 4: Revisar `ci`**

  Probar generación idempotente, colisiones con workflows existentes, compatibilidad por proyecto y valor frente a una plantilla versionada sin generador.

- [ ] **Step 5: Gate de ola A**

  Aceptar una recomendación transversal solo si existe evidencia de dos consumidores o una obligación transversal; de lo contrario recomendar piloto o uso local.

### Task 5: Revisar la ola B — capacidades condicionadas por contexto

**Files:**
- Create in VCX: `docs/tooling/brix-catalog/reviews/seeding.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/image-intake.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/spec-generator.md`

**Interfaces:**
- Consumes: Task 3 template, any durable proprietary image-intake report found by Task 1, and separately authorized project fixtures.
- Produces: recommendations that distinguish reusable engine from consumer adapters.

- [ ] **Step 1: Revisar `seed` sin tocar productos reales**

  Usar el fake driver y fixtures no sensibles para run/validate/partial/clean/recovery. Evaluar el motor reusable por separado de cada driver; un driver de Teyst o cualquier otro producto requiere autorización propia.

- [ ] **Step 2: Consolidar `image intake`**

  Si existe un reporte durable, referenciarlo por ruta y revisión y evaluar si sus condiciones siguen vigentes. Si no existe, registrar el gap y no copiar conclusiones, defectos ni disparadores desde conversaciones o desde Brix.

- [ ] **Step 3: Revisar el generador actual `brix idea`**

  Medir calidad y reproducibilidad de `SPEC.md`, dependencia de Gemini, tratamiento de secretos, retries y costo. Resolver por diseño el renombre a `brix spec` antes de introducir la nueva semántica de `/idea`.

- [ ] **Step 4: Gate de ola B**

  Prohibir recomendaciones globales basadas únicamente en el fake driver, un fixture sintético o un único proyecto.

### Task 6: Revisar la ola C — skills candidatas y capacidades objetivo

**Files:**
- Create in VCX: `docs/tooling/brix-catalog/reviews/killer-questions.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/llm-council.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/council-by-file-target.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/idea-intake-target.md`
- Create in VCX: `docs/tooling/brix-catalog/reviews/reference-architecture-target.md`

**Interfaces:**
- Consumes: candidate skill revisions, documented target contracts and explicit run budgets.
- Produces: `pilot`, `improve_brix`, `defer`, `replace` or `no_fit`; never simulated implementation status.

- [ ] **Step 1: Evaluar `brix-killer-questions`**

  Usar propuestas ficticias solo para verificar forma, determinismo y controles técnicos; etiquetar la evidencia como sintética y no inferir valor ni cambio decisional. Medir valor, falsos bloqueos, repetición y atención humana únicamente con una muestra real, baseline, decisor y criterios observables autorizados.

- [ ] **Step 2: Evaluar `brix-llm-council`**

  Diseñar presupuesto máximo, diversidad real de modelos, fallos parciales, repetición y utilidad incremental frente a una revisión independiente única. No ejecutar el consejo sin el gate de autoridad de Task 3 ni contar diversidad de persona como diversidad de modelo.

- [ ] **Step 3: Revisar el objetivo `brix council` / `/council` por archivo**

  Revisar por separado el contrato objetivo, compatibilidad con la skill, entradas por archivo, fallos parciales, presupuesto y estado `documented_target`. La evidencia de la skill no demuestra que el comando exista ni que su interfaz sea adecuada.

- [ ] **Step 4: Revisar el objetivo `/idea`**

  Separar extracción, plantilla, rondas de preguntas y gate humano. Comparar una capacidad compuesta con adaptadores delgados frente a un comando monolítico; no implementar hasta resolver compatibilidad con `brix spec`.

- [ ] **Step 5: Revisar arquitectura de referencia**

  Verificar si existe demanda recurrente y datos de entrada suficientes. Comparar plantilla explícita, skill guiada y motor estructurado; preferir plantilla hasta que dos consumidores demuestren lógica común estable.

- [ ] **Step 6: Gate de ola C**

  Ninguna capacidad objetivo recibe nota de implementación. Una propuesta convincente sigue siendo `documented_target` hasta que existan contrato ejecutable y evidencia.

### Task 7: Sintetizar el mapa de encaje y el backlog de mejoras

**Files:**
- Create in VCX: `docs/tooling/brix-catalog/summary.md`
- Create in VCX: `docs/tooling/brix-catalog/recommendations.json`
- Modify only if compatible: la fuente de la matriz visual de tooling VCX.

**Interfaces:**
- Consumes: all review files from Tasks 4–6.
- Produces: one recommendation per capability/consumer pair and a deduplicated improvement backlog.

- [ ] **Step 1: Construir la matriz de encaje**

  Columnas: capacidad, revisión, estado real, consumidor, problema, recomendación, evidencia, confianza, bloqueos, dueño, autoridad y próxima revisión.

- [ ] **Step 2: Deduplicar mejoras**

  Agrupar problemas compartidos —por ejemplo procedencia, contratos de driver, diagnósticos o identidad de operación— solo cuando una interfaz común reduzca duplicación observable.

- [ ] **Step 3: Priorizar por valor y riesgo**

  Ordenar por valor esperado, riesgo reducido, esfuerzo y dependencia. Mantener separados costo estimado, presupuesto autorizado y gasto real.

- [ ] **Step 4: Proponer tres horizontes**

  `now`: correcciones que desbloquean evidencia; `next`: pilotos con consumidor y presupuesto; `later/not_now`: ideas sin demanda o con dueño no resuelto.

- [ ] **Step 5: Actualizar la vista solo como derivado**

  Si la matriz visual puede consumir `recommendations.json` sin duplicar fuentes, integrarla. Si exige otra fuente editable, dejar el cambio fuera y documentar el gap.

### Task 8: Realizar el gate humano de decisiones

**Files:**
- Modify in VCX only after approval: registros de evaluación/adopción que correspondan.
- Create in the owning project only after approval: backlog or adapter plan particular.

**Interfaces:**
- Consumes: Task 7 summary and exact revisions.
- Produces: decisions with authority, scope and review triggers; no implicit rollout.

- [ ] **Step 1: Presentar bloqueos primero**

  Mostrar capacidades que fallan gates, luego oportunidades y alternativas. No usar el score para esconder una falla bloqueante.

- [ ] **Step 2: Pedir decisión por lote pequeño**

  Como máximo cuatro decisiones relacionadas por sesión: `adopt`, `pilot`, `improve`, `defer`, `replace` o `retire`, cada una con consumidor y revisión.

- [ ] **Step 3: Registrar solo lo aprobado**

  Conservar recomendaciones no aprobadas como propuestas; no convertir silencio o reporte favorable en autoridad.

- [ ] **Step 4: Abrir planes particulares**

  Cada mejora de Brix o adapter de proyecto obtiene un plan independiente y verificable en su repositorio propietario.

### Task 9: Automatizar la deriva después del primer ciclo

**Files:**
- Create in VCX: `scripts/check_brix_catalog.mjs`
- Create in VCX: `tests/check-brix-catalog.test.mjs`
- Modify in VCX: el workflow de verificación que ya ejecute scripts documentales, si existe y el cambio es autorizado.

**Interfaces:**
- Consumes: validated `catalog.json` from Task 1 and an explicit Brix checkout path/revision.
- Produces: deterministic diagnostics; never updates the catalog automatically.

- [ ] **Step 1: Escribir pruebas de deriva**

  Casos: nuevo comando, skill retirada, schema o driver público agregado/retirado, entry point cambiado, fuente inexistente, ID duplicado y revisión Brix distinta. Cada caso debe fallar con una acción concreta.

- [ ] **Step 2: Verificar que fallen**

  Ejecutar `node --test tests/check-brix-catalog.test.mjs`; esperar fallos por validador inexistente.

- [ ] **Step 3: Implementar el validador mínimo**

  Firma pública: `checkCatalog({ catalogPath, brixRoot, expectedRevision }) -> { ok, diagnostics }`. Solo lee rutas explícitas; no busca repositorios hermanos.

- [ ] **Step 4: Verificar pruebas y repositorios ausentes**

  El comando debe fallar de forma accionable si Brix no está disponible, no clonar ni descargar por sí mismo.

- [ ] **Step 5: Integrar CI con revisión fijada**

  El workflow recibe la ubicación de Brix de forma explícita o valida solo la estructura del snapshot. No depende de una ruta local de Conductor.

- [ ] **Step 6: Commit de automatización**

  Mantener separado este commit de las decisiones de adopción.

## Orden y criterio de cierre

1. Tasks 1–3 establecen la fuente y el método.
2. Tasks 4–6 pueden ejecutarse en paralelo por capacidad una vez aprobada la rúbrica.
3. Task 7 integra sin alterar recomendaciones originales.
4. Task 8 requiere autoridad humana y se ejecuta por lotes pequeños.
5. Task 9 solo comienza después de que el primer ciclo completo demuestre que el esquema no necesita cambios materiales.

La revisión termina cuando todas las entradas del snapshot tienen estado observado, al menos una recomendación por consumidor pertinente, evidencia o gap explícito, dueño, autoridad pendiente y disparador de revisión. No termina porque todas las capacidades hayan sido adoptadas.

## Baseline observada al preparar el plan

- Árbol de trabajo limpio antes de agregar este plan.
- Brix `HEAD`: `1eedd1c7a033accb462bd3341441ea99ac29e3f9`.
- `origin/main`: `591c25f4aed01f0f68f25f1f7a59c9b21959bd66`.
- Node.js: requisito declarado `>=24`.
- Suite completa: `205` pruebas aprobadas, `0` fallidas, ejecutadas con `find tests -type f -name '*.test.mjs' -print0 | sort -z | xargs -0 node --test`.
- Esta baseline demuestra regresión técnica cubierta por las pruebas existentes; no demuestra encaje, ahorro, adopción, seguridad efectiva de drivers ni valor en consumidores reales.
