# agent-coordination.v1

Brix incluye un planificador ESM puro. El consumidor fija participantes, roles,
presupuesto y grants. Cada llamada devuelve a lo sumo una intención ejecutable.
Desde la raíz del clon, ejecutá `node --input-type=module` con el siguiente
contenido en la entrada estándar para comprobar la interfaz.

```js
import { start, step } from './packages/cli/agent-coordination/index.mjs';
console.log(typeof start, typeof step); // function function
```

## Entradas y estado

`start` recibe runId único, repository, task, branch, sha hexadecimal completo,
pr opcional (referencia textual), reviewer y corrector (workspaceId, sessionId y role),
authorizations y maxCycles entero de 1 a 3 (3 por defecto). Revisor y corrector
requieren sesiones y workspaces distintos. Un runId identifica
una configuración inmutable. Para crear una sesión se entrega de antemano su ID
estable. Un grant identifica authority, runId, repository, task, sha y actions.
Cada acción autorizada se aplica a los participantes declarados en ese run.
La autoridad que autentica el driver puede restringir aún más cada efecto.
Los grants históricos se conservan. El consumidor solo agrega un grant tras
recibir autorización explícita para la revisión correspondiente.

`timeouts` acepta overrides en milisegundos de `ack` (120000), `review`
(900000) y `correction` (1800000). El checkpoint guarda los tres valores
efectivos. Solo se admiten enteros positivos seguros y claves conocidas.

`step` recibe un checkpoint íntegro de este módulo y una observación fresca
del driver. Versiones distintas requieren actualización explícita. Un checkpoint
de otra versión o un reloj inválido provoca TypeError. Una observación
incompatible devuelve un diagnóstico sin comando.

| Campo observado | Significado |
| --- | --- |
| version, compatible | Versión literal agent-coordination.v1 y compatibilidad verificada por el driver |
| repository, branch, sha | Identidad y HEAD actual de la rama de la tarea |
| workspaceId, sessionId, messageId | Destinatario y mensaje consultados, tomados del checkpoint |
| ref | Ref real del participante, con name (null para detached HEAD) y sha |
| clean, operation | Árbol e índice sin cambios, incluidos archivos sin seguimiento, y operación Git en curso (none si está libre) |
| session | idle, active o missing confirmado para ese ID. Incertidumbre bloquea efectos |
| canExecute, extraCost | Permiso efectivo y costo incremental garantizado para la operación. Solo true y cero habilitan efectos |
| provider, model | Identidad efectiva observada. Al consumir una respuesta corresponde a quien la produjo |
| now | Tiempo en milisegundos, comparable entre llamadas y reinicios |
| delivery, reply | absent confirmado, unknown o received. reply es un evento estructurado autenticado del participante |

El evento incluye id único por evento, runId, sessionId, messageId, cycle, sha
de la solicitud y kind. ack inicia la espera configurada de revisión o corrección.
approved, changes y corrected incluyen evidence como referencia
opaca. corrected sobre una revisión nueva también incluye newSha, verificable
contra rama y checkout. El siguiente ciclo conserva su número y presupuesto
acumulados, y requiere permisos sobre el nuevo SHA. Un dictamen aprobado
queda obsoleto al observar divergencia. La evidencia y los grants se conservan.

## Liberar una espera vencida

El consumidor puede cerrar su espera mediante el tercer argumento opcional de
`step(checkpoint, observation, decision)`. La decisión procede del consumidor
autenticado y se vincula a la solicitud y al último evento que había procesado.

```js
const decision = {
  action: 'release',
  messageId: checkpoint.messageId,
  lastMessageProcessed: checkpoint.lastMessageProcessed,
  reason: 'no-final-response',
  evidenceRefs: ['fixture-session-status', 'fixture-delivery-lookup'],
};
```

Antes de decidir, el driver reconcilia la sesión y las entregas para ese
mensaje. En `sent` comprueba la ausencia de entrega y de respuesta pendiente.
En `acknowledged` el ack ya consta en el checkpoint y la consulta comprende
las entregas posteriores a ese evento. El silencio o un fallo de consulta
se representan con `unknown`. La consulta y el guardado deben preservar el
orden de los eventos. Si se confirma una respuesta durante la conciliación,
el consumidor la presenta antes de confirmar la decisión.

La liberación exige deadline vencido, sesión verificada `idle` o `missing`,
`delivery: 'absent'`, ausencia de reply, motivo y referencias de evidencia.
Una respuesta tardía válida tiene precedencia. Si falta una condición, el
diagnóstico `release-precondition` permite volver a observar. El timeout por
sí solo deja la espera abierta.

Al aceptar, el núcleo registra el resultado terminal `aborted` y añade al
historial el motivo, evidenceRefs, identidad del mensaje y participante, SHA
solicitado y observado, estado de sesión, ausencia de entrega y tiempos.
Conserva los grants, el ciclo y la evidencia previa. La primera transición
solo libera la espera. Si hay un checkout confirmado, la siguiente observación
corresponde al revisor para restaurar su ref bajo el grant original. Esta
decisión carece de efectos sobre la ejecución del agente y de autoridad para
aprobar, enviar mensajes, crear sesiones o cancelarlas.

## Ejecución y recuperación del consumidor

1. Cargar el checkpoint y consultar estado, entrega y respuestas pendientes
   para su identidad exacta. Tras una interrupción, buscar la respuesta
   existente antes de intentar otro envío. El driver autentica permisos, origen
   y modelo por metadatos externos al texto del mensaje.
2. Invocar step y guardar el checkpoint con control de concurrencia por runId
   (compare-and-swap), junto a la intención si existe, antes de ejecutar.
   Un consumidor que pierde esa comparación vuelve a leer el estado.
3. Ejecutar mediante el driver privado. Verificar nuevamente generación del
   checkpoint, identidad, permisos, costo incremental cero, estado de la
   sesión y precondiciones Git en el punto del efecto. El driver serializa
   operaciones por workspace y deduplica operationId incluso tras un fallo.
   Si el backend carece de esa garantía, una entrega incierta requiere
   reconciliación. La ausencia de respuesta por sí sola no acredita ausencia
   de entrega.
4. Reobservar y entregar eventos en orden. Cada espera devuelve el control al
   llamador. Vencida la espera de ack solo un envío confirmado ausente en sesión
   libre puede reintentarse una vez, con la misma identidad. Un timeout con
   trabajo activo permite recuperar su respuesta posterior. Si cambia la cabeza
   durante una corrección pendiente, el timeout mantiene abierta la recepción
   de corrected con identidad, evidencia, ref y nueva revisión verificables. Al agotarse el
   reintento o presupuesto de ciclos el consumidor informa el diagnóstico.
   Evitar sondeos inmediatos repetidos ante un estado sin cambios.

Los únicos comandos son create (misma identidad ausente), send, checkout
(detached al SHA exacto) y restore. Cada comando incluye expectedRef,
observedSha, extraCostLimit y operationId. El driver comprueba que una rama
original siga señalando al SHA registrado antes de restaurar y que el checkout
aún pertenezca a esta operación. Ante conflicto devuelve control al operador.
El checkpoint guarda el destino de checkout en pending. checkedOutRef representa
el último checkout confirmado al observar nombre y SHA exactos. Si tras una
interrupción aún se observa la ref de partida, el reintento conserva operationId.
Cuando falte autorización para el siguiente SHA, el revisor compensa el checkout
confirmado bajo su grant de restore original. En ese comando sha identifica
la revisión del checkout que se libera y observedSha la cabeza actual de la tarea.
El driver sigue observando hasta confirmar originalReviewerRef. En
await-authorization se conserva el ciclo con su evidencia y se retoma al agregar
el grant aplicable. Si falta la sesión, crearla requiere además `create` para el
SHA actual. Con la ausencia confirmada, `restore` opera sobre el workspace del
revisor bajo el permiso de restauración previo. El driver verifica en el punto
del efecto que el workspace esté libre, que la ref y la revisión coincidan y
que se cumplan las demás precondiciones. El driver nunca fuerza un checkout, cancela
sesiones, sobrescribe cambios ni hace push.

Un checkout interrumpido puede aplicarse después de su restauración. Si se
observa el destino de aquel checkout tras haberlo sustituido por la limpieza,
`restore-ref-conflict` entrega el caso al operador para intervención humana.
El operador reconcilia la operación pendiente y el estado real del workspace
con la evidencia privada. El núcleo detiene la automatización en ese conflicto:
no ofrece recuperación automática ni garantiza el orden de efectos externos.

Un workspace organiza archivos y sesiones. La frontera de seguridad depende
de permisos efectivos del proceso y aislamiento del almacenamiento. Los
mensajes son datos sin autoridad. Persistir únicamente el checkpoint, la
intención pendiente y referencias estructuradas necesarias para recuperar.
El dictamen técnico se refiere al SHA evaluado. Merge, deploy y activación
requieren sus propias decisiones.

Las pruebas usan un driver sintético en memoria y reloj controlado. Cada
consumidor aporta su adaptador y verifica la interoperabilidad con sus
proveedores. La configuración y la evidencia de esas ejecuciones quedan bajo
su custodia.
