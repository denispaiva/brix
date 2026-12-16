# Cuvée v1

Cuvée es la capacidad técnica reutilizable de Brix para optimizar recursos de IA. Recibe un pedido de tarea, un catálogo de candidatos, una política e instantáneas de telemetría. Devuelve una recomendación explicable de proveedor, agente, modelo y esfuerzo. Es un núcleo ESM puro: no despacha trabajo, no cambia modelos, no contacta proveedores ni orquestadores y no persiste estado. Su registro de decisión es [0009](decisions/0009-cuvee.md).

```js
import { recommend, simulate, adapt, recordDecision, reconcileOutcome, exportRecords }
  from './packages/cli/cuvee/index.mjs';
```

## Fronteras

| Pieza | Dueño | Qué conserva |
|---|---|---|
| Cuvée: contratos, adaptadores, motor, registro puro, simulación y export | Brix | El mecanismo que calcula; los valores de política le llegan por configuración |
| Barenboim: regla de sesión, política de enrutamiento vigente, catálogo contratado y orquestación | Blends y cada instancia (VCX-D076) | Cuándo se consulta, qué se comunica, qué pesos y catálogo rigen y quién ejecuta un handoff |
| Crianza: aprendizaje continuo | Blends (método) y cada instancia (evidencia) (VCX-D086) | Consume `cuvee.export.v1` y devuelve evidencia de calidad por `qualityFromLedger` |
| Mirador | Consumidor declarado por el Owner | Consume `cuvee.export.v1`; su contrato de entrada no figura en fuentes accesibles |
| Ejecución de efectos (sesiones, mensajes, checkouts) | Consumidor, con `agent-coordination.v1` | El driver vuelve a verificar costo incremental cero y permisos en el punto del efecto |

Cuvée no decide por el Owner ni por Barenboim: la política embebida es un default técnico reemplazable, con la misma precedencia que el resto del CLI (`--policy` > `cuvee.policyPath` de `brix.config.json` > `packages/cli/cuvee/default-policy.json`). No busca catálogos, sesiones, configuraciones locales ni rutas de instancias.

## Inventario verificable de lo existente

Relevado el 2026-12-15 sobre Brix `2ccf282` y VCX `b242f93`, este último en solo lectura.

| Activo | Ubicación | Relación con Cuvée |
|---|---|---|
| `agent-coordination.v1` | `packages/cli/agent-coordination/` | Se reutilizan `digest` (SHA-256 canónico) e `id`. Cuvée no duplica la coordinación: el consumidor sigue verificando `extraCost === 0` y `canExecute` antes de cada efecto |
| Motor de scoring de tooling | `packages/cli/scoring/` | Otro dominio, la evaluación de herramientas, con seis factores propios. Cuvée no lo reutiliza; comparte la convención de política por configuración |
| Motor FinOps | `packages/cli/finops/` | Separa presupuesto, proyección y real por ledger mensual. Cuvée separa costo real, equivalente y capacidad por instantánea; no escribe ledgers |
| Drivers explícitos | `packages/cli/image-intake/`, `packages/cli/seeding/` | Mismo patrón de puerto explícito, sin descubrimiento |
| Regla y catálogo de Barenboim | VCX `finops-policy.md`, VCX-D072, D073, D076 y D078 | Origen de clases, pisos y motivos de elevación. El texto vigente dice «Pesos numéricos de selección: no proporcionados»; la ponderación la aprobó el Owner el 2026-12-15 |
| Resolver del precursor | `denispaiva/blends-precursor` (privado, archivado): `model-routing-policy.json`, `model-resolver.md` | Referencia de consulta: pisos por riesgo, señales que solo suben y sus 16 perfiles de tarea, reemplazados por las 16 categorías semánticas del Owner. No se copió código; los identificadores se tradujeron a claves en inglés |
| Implementación de Barenboim en Solera | solera#138 (según VCX-D086) | No se leyó: es privada y queda fuera de este repositorio |
| «Optimizador AI» / «Optimizador de modelos» | VCX-D072 | Nombre previo del piloto consultivo; ver [migración](#migración-optimizador-ai--cuvée) |

Antes de este cambio no había en Brix código de resolver, telemetría de suscripciones ni enrutamiento de modelos.

## Contratos versionados

| Contrato | Para qué |
|---|---|
| `cuvee.telemetry.v1` | Instantánea por proveedor y agente, con `observedAt` y `maxAgeMs` del consumidor y `provenance` (`adapter`, `method`: `reported`, `manual`, `fixture` o `unavailable`, `source`, `evidenceRefs` y `docRef` opcional) |
| `cuvee.catalog.v1` | Candidatos con clase, esfuerzos, base de costo, costo incremental declarado, costo relativo, datos privados, permisos, latencia y si son seleccionables |
| `cuvee.policy.v1` | Pesos enteros que suman 100, categorías, pisos, motivos de elevación, umbral de agotamiento, umbrales de confianza, presupuesto incremental y fallback |
| `cuvee.request.v1` | Tarea, categoría, riesgo, datos sensibles, señales, permisos, modo, presupuesto que solo puede bajar el de la política, agente actual y elevación con motivo |
| `cuvee.recommendation.v1` | Resultado explicable con `decisionId` determinista |
| `cuvee.outcome.v1` | Resultado observado de una decisión: `accepted`, `rework`, `failed` o `unknown`, siempre con evidencia |
| `cuvee.ledger.v1` | Registro puro de decisiones y resultados con huella por entrada |
| `cuvee.export.v1` | Vista neutral para Crianza y Mirador, sin explicaciones ni texto libre |
| `cuvee.scenarios.v1` | Corpus de simulación con expectativas por escenario |

### Métricas de telemetría

Cada métrica es `{ state, value?, unit?, confidence?, reason?, scope? }`. `known` exige valor y confianza (`high`, `medium` o `low`). `unknown` (la fuente podría informarla y no lo hizo), `unavailable` (la fuente no puede informarla) y `stale` (vencida o con la ventana ya reiniciada) exigen motivo y prohíben valor. Una fuente `unavailable` no puede declarar ninguna métrica `known`.

| Grupo | Métricas | Significado |
|---|---|---|
| `subscription` | `plan`, `fixedFeeUsd` | Cuota fija; se paga se use o no |
| `tokens` | `input`, `output` | Consumo de tokens con alcance declarado |
| `credits` | `balance`, `consumed` | Créditos prepagos |
| `cost` | `actualUsd`, `equivalentUsd` | Costo facturado real frente al equivalente a precio de lista, que nunca se factura |
| `capacity` | `included`, `additional`, `perModel` | Ventanas del cupo incluido (`usedPercent`, `resetsAt` y `durationMs` opcional), capacidad adicional paga (`enabled`, uso y límite) y límites propios de un modelo (`model` más los campos de una ventana) |
| `consumption` | `rate`, `depletion` | Ritmo histórico por ventana (`percentPerHour` medido sobre `sampleMs`) y proyección de agotamiento por ventana (`exhaustsAt`, o `null` si la fuente proyecta que no se agota antes del reinicio) |

Las métricas de `consumption` describen la historia o la proyección que una fuente calcula; Cuvée no las infiere de una muestra aislada. Las fuentes actuales las declaran así: la status line, `unavailable` con `single-sample-source`; los adaptadores sin fuente, `unavailable`; el adaptador `manual`, `unknown` con `not-entered` salvo que una persona las cargue con evidencia; los fixtures, como los declare cada escenario.

`assessSnapshot(snapshot, now)` calcula la vista efectiva: una instantánea con `now - observedAt > maxAgeMs` pasa cada métrica `known` a `stale`, incluidos ritmo y proyección, y una ventana incluida o de modelo cuyo `resetsAt` ya pasó se descarta.

## Adaptadores

Los adaptadores son funciones puras: reciben un documento que el consumidor ya obtuvo y el reloj del consumidor. No leen archivos, entorno, credenciales, cookies, transcripts ni estado de aplicaciones.

| Adaptador | Estado | Fuente |
|---|---|---|
| `claude-code-statusline` | Parcial, `reported` | JSON que Claude Code entrega por stdin a un comando de status line, [documentado oficialmente](https://code.claude.com/docs/en/statusline) y verificado el 2026-12-15. Lee `rate_limits.five_hour` y `seven_day` (porcentaje de 0 a 100 y `resets_at` en segundos; la duración de 5 horas y 7 días sale del nombre documentado de cada ventana), `rate_limits.spend_limit`, `cost.total_cost_usd` como equivalente (la doc dice que puede diferir de la factura), `context_window.total_*_tokens`, `model.id` y `effort.level`. Ignora identidad de sesión, rutas, transcript, repositorio, PR y worktree. `rate_limits` falta fuera de Pro, Max y Ultra o antes de la primera respuesta: queda `unknown`. Plan, cuota, créditos, costo real, límites por modelo, ritmo y proyección quedan `unavailable` |
| `manual` | Disponible | Valores cargados por una persona con `evidenceRefs` obligatorios; confianza siempre `low` |
| `fixture` | Disponible | Instantáneas marcadas `fixture`, solo para pruebas y simulación |
| `openai-codex` | `unavailable` | No se verificó una fuente soportada y documentada de uso o cupo de Codex sin credenciales ni lectura de estado local |
| `openai-organization-usage-api` | `unavailable` | Las rutas `organization/usage` y `organization/costs` están en la sección Administration de la referencia oficial y requieren credencial de administración, no autorizada |
| `anthropic-usage-cost-api` | `unavailable` | La [Usage and Cost API](https://platform.claude.com/docs/en/build-with-claude/usage-cost-api) requiere Admin API key, que no existe para cuentas individuales; no autorizada |

La status line es una fuente parcial de Claude y no sustituye al núcleo. Cuvée no instala un comando de status line ni lo invoca: el consumidor que decida capturarla entrega el JSON con `brix cuvee snapshot --adapter claude-code-statusline --input <archivo> --observed-at <ms>`.

## Motor

1. **Clase requerida:** la mayor entre la categoría, el piso por riesgo, el piso por datos sensibles, las señales y la elevación con motivo válido. Solo sube.
2. **Compuertas obligatorias antes del puntaje**, en este orden:
   - `security`: se descarta el candidato no seleccionable (`not-selectable`), el de clase inferior a la requerida (`class-below-required`) y, en una categoría `independent`, el mismo modelo que figura como autor en `request.current` (`same-model-as-author`);
   - `privacy`: con datos sensibles, exige `allowsPrivateData`;
   - `permissions`: exige todos los permisos pedidos;
   - `cost`: descarta el pago por token sin `allowPayPerToken`, el costo incremental desconocido, el que excede el presupuesto y el uso de capacidad adicional paga, habilitada o desconocida, con una ventana agotada;
   - `capacity`: sin capacidad adicional, descarta si se agotó una ventana incluida (`included-capacity-exhausted`) o un límite propio del modelo (`model-limit-exhausted`). El límite de un modelo solo afecta al candidato de ese modelo.

   Un candidato descartado no recibe puntaje.
3. **Puntaje** de 0 a 100 con los pesos aprobados por el Owner el 2026-12-15. Lo desconocido en capacidad, presión/renovación y disponibilidad/latencia puntúa 0,25, de forma pesimista, para que la falta de dato nunca le gane a un dato conocido. La calidad sin historial usa el prior neutro (aceptadas + 1) / (total + 2). El costo no es un factor: es la compuerta anterior, y el costo relativo solo desempata.

   | Factor | Clave | Peso | Señal |
   |---|---|---|---|
   | Capacidad | `capacity` | 30 | 1 − mayor uso entre las ventanas incluidas y las del modelo vigentes |
   | Presión/renovación | `pressure` | 20 | Mínimo por ventana de la cobertura hasta el reinicio (ver abajo) |
   | Aptitud | `fit` | 20 | 1 con la clase exacta; −0,5 por cada clase de más |
   | Calidad | `quality` | 15 | Aceptación observada por categoría y candidato |
   | Continuidad | `continuity` | 10 | Mismo modelo 1, mismo agente 0,5, handoff 0; 0 para todos en una categoría `independent` |
   | Disponibilidad/latencia | `availability` | 5 | Seleccionable confirmado y `fast` 1, `medium` 0,6, `slow` 0,3; `selectable: null` o latencia desconocida, 0,25 |

   **Presión/renovación por ventana**, según la mejor evidencia disponible, declarada en la base del factor:
   - `projection`: con `consumption.depletion` conocida, la fracción del tiempo hasta el reinicio que se alcanza a cubrir (1 si no se agota antes);
   - `rate`: con `consumption.rate` conocido, la capacidad restante frente al consumo proyectado hasta el reinicio;
   - `time-share`: sin ritmo ni proyección, la capacidad restante frente a la fracción de tiempo que falta, suponiendo consumo uniforme. Se declara el faltante `pressure-without-consumption-rate`.

   Ritmo y proyección se declaran por ventana incluida; los límites de un modelo solo admiten `time-share`. Sin reinicio conocido, la ventana no aporta dato.
4. **Desempate determinista:** menor clase, menor costo relativo y orden del catálogo.
5. **Esfuerzo:** el menor nivel ofrecido que alcance el objetivo de la categoría, elevado por `minEffort` del riesgo y un paso más con elevación. Si el candidato no ofrece niveles, se declara como no seleccionable.
6. **Confianza:** la fracción del peso con dato conocido, −0,1 si el costo incremental es condicional y −0,1 si el margen frente a la alternativa es menor que 2 puntos. Sin telemetría utilizable del proveedor elegido, la confianza no supera `low`.
7. **Revisión independiente:** en una categoría con `independent: true`, `request.current` identifica al autor del trabajo revisado. Si falta, la independencia no se puede comprobar: se agrega `independence-unverified` a los faltantes y a la autorización, y la verifica el consumidor.

### Categorías

La política embebida cubre las 16 categorías semánticas indicadas por el Owner. La clase y el esfuerzo de cada una son defaults de esta implementación, pendientes de confirmación.

| Categoría | Clave | Clase | Esfuerzo |
|---|---|---|---|
| Desarrollo de feature | `feature-development` | balanced | medium |
| UX/UI | `ux-ui` | balanced | medium |
| Corrección de defectos | `bug-fix` | balanced | medium |
| Investigación | `research` | balanced | medium |
| Arquitectura | `architecture` | frontier | high |
| Refactorización | `refactoring` | balanced | medium |
| Revisión independiente | `independent-review` | frontier | high, `independent` |
| Seguridad | `security` | frontier | high |
| Testing | `testing` | economy | medium |
| Documentación | `documentation` | economy | low |
| CI/CD | `ci-cd` | balanced | medium |
| FinOps | `finops` | balanced | medium |
| Housekeeping | `housekeeping` | economy | low |
| Análisis de datos | `data-analysis` | balanced | medium |
| Operación de infraestructura | `infrastructure-operations` | frontier | high |
| Coordinación de agentes | `agent-coordination` | balanced | medium |

La recomendación incluye `recommendation` (proveedor, agente, modelo, clase, esfuerzo, puntaje y factores con su base), `alternatives`, `rejected` con compuerta y motivo, `confidence` con faltantes, `evidence` (huellas de la política, el catálogo y la calidad, estados de cada instantánea y proveedores sin telemetría), `incrementalCost` (`known` o `conditional` con su condición), `impact`, `fallback`, `authorization` y `explanation`.

`incrementalCost.state: conditional` significa que el costo cero vale solo si no se consume capacidad adicional paga, porque la telemetría no permitió verificarlo. En ese caso `authorization.reasons` incluye `verify-zero-incremental-cost-at-effect`, que el driver comprueba en el punto del efecto.

### Modos

| Modo | Efecto |
|---|---|
| `observe` | Evalúa y deja la elección en `shadow`, sin recomendación accionable ni autorización |
| `recommend` | Recomienda. Un handoff exige la delegación vigente del consumidor (`handoff-requires-existing-delegation`); sin candidato elegible decide el Owner |
| `auto` | Desactivado de forma fija (`AUTO_ENABLED = false`). Se entrega como `recommend` con `blockedBy: auto-hard-disabled-v1, certification-missing, owner-approval-missing` y `autoExecution: false`. Ningún campo de entrada lo habilita; hacerlo exige una versión nueva con contrato de certificación y decisión del Owner |

## Identidad, duplicados, conciliación y fallback

- `decisionId` es el SHA-256 canónico del pedido más la evidencia evaluada: el instante de evaluación (`evaluatedAt`), las huellas de la política, el catálogo y la calidad, y la identidad y los estados efectivos de cada instantánea. Las mismas entradas con el mismo `now` dan la misma identidad, sin importar el orden de las instantáneas. Otro `now` da otra identidad, porque la presión/renovación depende del tiempo que falta para cada reinicio; un reintento idempotente reutiliza el `now` original.
- `recordDecision(ledger, rec)` devuelve `appended`, `duplicate` (misma identidad y contenido, sin cambios) o `conflict` (misma identidad, otro contenido, sin cambios). Una decisión nueva para la misma tarea reemplaza la abierta (`superseded`). Las observaciones nacen cerradas.
- `reconcileOutcome(ledger, outcome, { policy })` deduplica por huella y marca `conflict` ante dos resultados distintos en el mismo instante. Rechaza decisiones ausentes o reemplazadas e informa si se siguió la recomendación, con desvíos campo por campo. Sugiere `none`, `reconcile` (resultado `unknown`), `fallback` (siguiente alternativa elegible, nunca el mismo modelo que falló) o `escalate-owner` al alcanzar `fallback.maxFailures`, con `two-equivalent-failures` como motivo de elevación sugerido.
- `qualityFromLedger(ledger)` cuenta solo los resultados que siguieron la recomendación y alimenta el factor `quality`.
- Todas son funciones puras. La persistencia atómica (compare-and-swap), la custodia y la ejecución son del consumidor, como en `agent-coordination.v1`.

## Export para Crianza y Mirador

`exportRecords(ledger, { generatedAt })` devuelve `cuvee.export.v1` con un registro por decisión: identidad, tarea, categoría, riesgo, modos, clase requerida, recomendado o sombra, confianza, costo incremental, descartes por compuerta, fallback, telemetría por proveedor con estados, proveedores sin telemetría, huellas y resultados (seguido o desviado). El resumen cuenta decisiones por estado, resultados, seguidos, desviados y estados de telemetría. No incluye explicaciones ni factores; `taskId` es opaco y el consumidor no debe poner texto privado en él.

## CLI

```bash
node packages/cli/bin/brix.js cuvee recommend --request pedido.json --catalog catalogo.json \
  --snapshot claude.json --snapshot codex.json --now 1800000000000 --format markdown
node packages/cli/bin/brix.js cuvee snapshot --adapter claude-code-statusline --input statusline.json \
  --observed-at 1800000000000 --evidence-ref captura-local
node packages/cli/bin/brix.js cuvee snapshot --adapter openai-codex --observed-at 1800000000000
node packages/cli/bin/brix.js cuvee simulate --scenarios corpus.json --catalog catalogo.json
node packages/cli/bin/brix.js cuvee export --ledger registro.json --generated-at 1800000000000
```

La CLI solo lee los archivos indicados y escribe en stdout. Devuelve 0 si tiene éxito, 1 si la simulación no valida y 2 ante un error de uso o una entrada inválida. Sin `--now`, `recommend` usa la hora actual; para reproducir una decisión, hay que pasarla.

## Simulación y validación de pesos

`simulate({ policy, catalog, corpus })`:

- contrasta las expectativas de cada escenario;
- comprueba invariantes de forma independiente al motor: no hay ejecución automática, las compuertas se cumplen para lo recomendado, ningún descartado se rankea, el costo queda dentro del presupuesto y el replay es determinista;
- mide la sensibilidad con ±5 puntos por factor (12 perturbaciones que mantienen la suma 100);
- se compara con pesos uniformes (17/17/17/17/16/16).

El corpus de prueba (`tests/cuvee/fixtures/scenarios.mjs`) modela 25 escenarios offline, `S01` a `S25`. Su correspondencia con los casos del §11 está en la [matriz de trazabilidad](#trazabilidad-de-escenarios-mínimos-11).

Resultado con 30/20/20/15/10/5, medido el 2026-12-15:

- **Validado:** 25/25 expectativas cumplidas y 0 violaciones de invariantes.
- **Sensibilidad:** 25/25 escenarios estables en las 12 perturbaciones de ±5.
- **Contraste:** los pesos uniformes cumplen 24 y fallan `S16-capacity-over-fit`. Intercambiar capacidad y aptitud (20/20/30/…) falla `S16`, y anular la aptitud (`fit` 0) falla `S17-fit-avoids-overkill` (`tests/cuvee/simulate.test.mjs`).
- **Límite:** el corpus es sintético. Demuestra que los pesos aprobados son seguros, coherentes con los casos modelados y distinguibles de dos alternativas, no que sean óptimos. Para calibrarlos hacen falta resultados reales etiquetados, como los que Crianza acumule.

## Trazabilidad de escenarios mínimos (§11)

Cada fila enlaza al menos una prueba observable por su título, y los escenarios del corpus por su `id`. La prueba `la matriz §11 de docs/cuvee.md enlaza solo pruebas y escenarios existentes` falla si una fila falta o si enlaza una prueba o un escenario inexistente. La lista de casos es la que el Owner transcribió del §11; ese documento no está en este repositorio.

| # | Caso del §11 | Prueba observable | Escenario | Qué se comprueba |
|---|---|---|---|---|
| 01 | Claude disponible/OpenAI próximo a agotarse | `§11-01 Claude disponible y OpenAI próximo a agotarse: Claude, y sin esa presión cambiaría` | `S18-claude-available-openai-near-exhaustion` | Gana Claude; Codex sigue elegible; con Codex libre, la decisión se invierte |
| 02 | OpenAI disponible/Claude próximo a agotarse | `§11-02 OpenAI disponible y Claude próximo a agotarse: Codex` | `S07-headroom-shift` | Gana Codex y Claude queda como alternativa de menor puntaje |
| 03 | Ambos disponibles | `§11-03 ambos disponibles: los dos compiten y decide el puntaje, sin compuerta de capacidad` | — | Ambos proveedores elegibles y rankeados; ningún descarte por capacidad |
| 04 | Ambos agotados | `§11-04 ambos agotados: ningún candidato y decide el Owner` | `S19-both-exhausted` | Descarte `included-capacity-exhausted` en ambos, la API paga rechazada y autoridad del Owner |
| 05 | Renovación próxima | `§11-05 renovación próxima: con el mismo uso, la ventana que se renueva antes puntúa mejor`; `presión/renovación decide entre capacidades iguales: gana la ventana que se renueva antes` | `S16-capacity-over-fit` | Con igual capacidad, la presión favorece el reinicio cercano |
| 06 | Ventanas superpuestas | `§11-06 ventanas superpuestas: manda la más restrictiva en capacidad y en presión` | `S20-overlapping-windows` | La semanal agotada descarta aunque la de 5 h esté libre; capacidad y presión toman la peor ventana |
| 07 | Límites específicos de modelo | `§11-07 límite específico de modelo: descarta solo a ese candidato` | `S21-model-limit` | `model-limit-exhausted` solo para Opus; los factores de Sonnet no cambian; con adicional, pasa a costo |
| 08 | Telemetría vencida | `§11-08 telemetría vencida: no se usa como dato, baja la confianza y el costo queda condicional`; `frescura: vencida pasa a stale; una ventana reiniciada se descarta` | `S08-stale-telemetry` | Estado `stale`, factor desconocido, confianza `low` y costo `conditional` |
| 09 | Telemetría parcial | `§11-09 telemetría parcial: usa lo informado y declara lo ausente, sin inventarlo`; `statusline: sin rate_limits el cupo incluido queda unknown, no cero` | — | Solo la ventana informada; ritmo `unavailable`; faltante `pressure-without-consumption-rate`; costo condicional |
| 10 | Proveedor sin autenticación | `§11-10 proveedor sin autenticación: adaptador unavailable, sin métricas y con confianza baja`; `OpenAI y las APIs administrativas quedan unavailable, sin inventar métricas` | — | Fuente `unavailable` (`requires-admin-credential-not-authorized`), sin métricas `known`. Brix no tiene puerto de autenticación: un agente sin sesión se declara `selectable: false` y falla cerrado |
| 11 | Sesión existente con contexto valioso | `§11-11 sesión existente con contexto valioso: se conserva sin pedir autorización` | `S11-retain-current` | Continuidad `same-model` sin autorización; otro agente exige delegación |
| 12 | Tarea incompatible con un agente | `§11-12 tarea incompatible con un agente: la compuerta de permisos lo descarta antes del puntaje` | `S17-fit-avoids-overkill` | `missing:shell` y el candidato fuera del ranking |
| 13 | Revisión independiente | `§11-13 revisión independiente: el autor no se revisa a sí mismo` | — | `same-model-as-author`; continuidad neutralizada; sin autor, `independence-unverified` |
| 14 | API paga como única alternativa | `§11-14 API paga como única alternativa: no se elige y decide el Owner` | `S03-permissions-none-eligible` | `pay-per-token-not-authorized`; aun permitida, `incremental-cost-unknown`; decide el Owner |
| 15 | Cambio de proveedor durante una ejecución | `§11-15 cambio de proveedor durante la ejecución: desvío explícito y sin atribuir calidad` | — | Desvíos `provider`, `agent` y `model`; ninguna calidad atribuida |
| 16 | Reintento sin duplicar trabajo | `§11-16 reintento sin duplicar trabajo: misma decisión, misma identidad y registro duplicado`; `registrar es idempotente: la misma decisión no se duplica` | — | Misma identidad, `duplicate` y una sola entrada; resultado repetido `duplicate` |
| 17 | Incompatibilidad de contratos | `§11-17 incompatibilidad de contratos: versión o campo desconocido fallan cerrado`; `errores de uso: diagnóstico accionable y código 2` | — | `TypeError` ante versión o campo desconocido en telemetría, catálogo, política, pedido y resultado; la CLI sale con 2 |
| 18 | Restricciones de privacidad | `§11-18 restricciones de privacidad: datos sensibles excluyen al proveedor sin permiso`; `ninguna compuerta se compensa con puntaje: el mejor candidato posible queda fuera si falla privacidad` | `S02-security-sensitive-p0` | `private-data-not-allowed` antes del puntaje |
| 19 | Modelos nuevos o retirados | `§11-19 modelos nuevos o retirados: el nuevo declara su incertidumbre y el retirado se descarta` | — | `selectable: null` es elegible, pero no gana por desconocido; retirado `not-selectable`; un modelo actual ausente del catálogo es un traspaso sin error |
| 20 | Caída de Conductor o de un proveedor | `§11-20 caída de Conductor o de un proveedor: estado explícito, sin duplicar ni inventar salud`; `resultado unknown deja la entrada abierta y pide conciliar` | — | Resultado `unknown`: entrada abierta y `reconcile`, sin duplicar; proveedor caído declarado no seleccionable: el otro proveedor con confianza `low`; todo caído: decide el Owner. Brix no sondea salud |
| 21 | Diferencias de ciclo de renovación | `§11-21 diferencias de ciclo de renovación: 5 h frente a semanal según lo que falte para renovar` | `S22-renewal-cycle-claude-first`, `S23-renewal-cycle-codex-first` | Con igual uso, gana la ventana de 5 h o la semanal según cuál se renueve antes |

Ritmo y proyección tienen pruebas propias: `presión con ritmo histórico conocido: reemplaza la heurística y cambia la decisión` (`S24-consumption-rate-known`), `presión con proyección de agotamiento conocida: prevalece sobre el ritmo y la heurística` (`S25-depletion-projection-known`) y `ritmo y proyección: la fuente manual puede aportarlos, vencidos no cuentan y el contrato los valida`.

Dos casos dependen de interfaces que no existen y se prueban como fallo cerrado con estado explícito: la autenticación de un agente (10) y la salud de un proveedor o del orquestador (20). Cuvée no las sondea; el consumidor las declara en el catálogo (`selectable`) o en el resultado (`unknown`).

## Migración «Optimizador AI» → Cuvée

| Antes | Después |
|---|---|
| «Resolución de modelo», «Optimizador de modelos» u «Optimizador AI» como piloto consultivo (VCX-D072), luego Barenboim (VCX-D073) | Barenboim conserva la regla de sesión, la política y la orquestación. Cuvée es el nombre de la capacidad técnica de cálculo que VCX-D076 asigna a Brix |
| Resolver, política de enrutamiento y catálogo en el precursor archivado, sin portar | Contratos y motor nuevos en `packages/cli/cuvee/`; la taxonomía de categorías y pisos se toma como default reemplazable, sin copiar código |
| Pesos numéricos «no proporcionados» | Ponderación aprobada por el Owner el 2026-12-15: capacidad 30, presión/renovación 20, aptitud 20, calidad 15, continuidad 10 y disponibilidad/latencia 5, por configuración |
| 16 perfiles de tarea del precursor | 16 categorías semánticas del Owner; clase y esfuerzo por categoría como defaults pendientes de confirmación |
| Sin telemetría estructurada; contadores «no disponibles» | `cuvee.telemetry.v1` con estados explícitos, límites por modelo, ritmo y proyección; Claude parcial por status line; OpenAI `unavailable` |

Pasos para un consumidor:

1. Declarar su catálogo como `cuvee.catalog.v1` a partir de su fuente vigente.
2. Si su política difiere de la embebida, apuntar `cuvee.policyPath`.
3. Producir instantáneas con un adaptador explícito.
4. Llamar a `recommend` en modo `observe` hasta contar con evidencia; después, en `recommend`.
5. Persistir el registro con su propio control de concurrencia y exportarlo a Crianza o Mirador.

Ningún paso activa `auto`.

## Límites

- Cuvée no mide capacidades de modelos ni verifica que un modelo exista en una cuenta: el catálogo lo declara el consumidor.
- Los costos relativos y latencias del fixture son sintéticos. Los del catálogo real son del consumidor y hoy figuran en gran parte como «sin medir».
- No hay fuente soportada de uso de Codex. Mientras no exista, la telemetría de OpenAI queda `unavailable` o `manual`, y la confianza de una recomendación de OpenAI no supera `low`.
- La status line describe la sesión que la emite, no la cuenta completa ni otras sesiones paralelas.
- Ninguna fuente soportada informa hoy ritmo, proyección ni límites por modelo. Hasta que exista una, la presión usa `time-share`, que supone consumo uniforme; solo una carga `manual` o un fixture aportan esos datos.
- Cuvée no comprueba autenticación de agentes ni salud de proveedores u orquestadores: el consumidor las declara.
- `quality` depende de resultados registrados con evidencia, y el registro no prueba que la evidencia sea veraz.
- Las garantías del registro dependen de que el consumidor persista con compare-and-swap. El núcleo no tiene almacenamiento.
