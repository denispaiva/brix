# agent-coordination.v1

Brix incluye un planificador ESM sin efectos externos que usa los módulos estándar
`node:crypto` y `node:util` de Node.js. El consumidor fija participantes, roles,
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
Un `expiresAt` opcional, en el mismo reloj que la observación, deja el grant
inactivo al alcanzarse ese instante. El historial conserva el grant. Un
calificador desconocido hace inaplicable el grant completo.
Cada acción autorizada se aplica a los participantes declarados en ese run.
La autoridad que autentica el driver puede restringir aún más cada efecto.
Los grants históricos se conservan. El consumidor solo agrega un grant tras
recibir autorización explícita para la revisión correspondiente.

`timeouts` acepta overrides en milisegundos de `ack` (120000), `review`
(900000) y `correction` (1800000). El checkpoint guarda los tres valores
efectivos. Cada plazo admite entre 1 y 86400000 ms. `globalTimeoutMs` vale
86400000 ms por defecto y admite hasta 604800000 ms (siete días). Estos son
límites técnicos para acotar la espera automática. La primera observación
compatible fija globalDeadline, que persiste al reiniciar. El driver usa un
reloj no decreciente, en milisegundos seguros con margen de siete días para
sumas. Cada despacho de send renueva el plazo de ACK de ese intento. Un ACK
correlacionado abre el plazo de la fase, limitado por globalDeadline. Con
`global-window-insufficient` o `global-timeout` el consumidor detiene los
sondeos automáticos y puede conciliar o pedir el cierre.

Un run posterior puede declarar `lineage: { parentRunId, firstCycle,
parentEvidenceRefs }`. El padre debe estar cerrado y su compensación resuelta
por el consumidor. El nuevo runId requiere sus propios grants. firstCycle
indica el primer ciclo absoluto (al menos 2 con lineage) y maxCycles cuenta
solo los ciclos locales. El consumidor comprueba la continuidad con el padre,
reserva el presupuesto de excepciones y deduplica su consumo. Las referencias
opacas del padre y de cada dictamen pueden identificar una revisión integral,
el registro consolidado de hallazgos, sus causas y regresiones, los cambios
de estado de esos hallazgos y la decisión de escalamiento.

`step` recibe un checkpoint íntegro de este módulo y una observación fresca
del driver. Versiones distintas requieren actualización explícita. Un checkpoint
de otra versión o un reloj inválido provoca TypeError. Una observación
incompatible devuelve un diagnóstico sin comando. El formato persistido es
`version: 'agent-coordination.v1', schema: 1`. El validador del módulo
comprueba al entrar los campos del checkpoint, su configuración, direcciones,
límites, estados y huella de la intención pendiente. Los prototipos previos
al esquema requieren conciliación manual de cualquier efecto abierto antes
de iniciar otro run. El consumidor protege la integridad del checkpoint en
su almacenamiento. Una huella calculable localmente sirve para comparar
contenido y carece de valor como credencial.

| Campo observado | Significado |
| --- | --- |
| version, compatible | Versión literal agent-coordination.v1 y compatibilidad verificada por el driver |
| repository, branch, sha | Identidad y HEAD actual de la rama de la tarea |
| workspaceId, sessionId, messageId | Destinatario y mensaje consultados, tomados del checkpoint |
| ref | Ref real del participante, con name (null para detached HEAD) y sha |
| clean, operation | Árbol e índice sin cambios, incluidos archivos sin seguimiento, y operación Git en curso (none si está libre) |
| session | idle, active, running, missing o unknown para ese ID. Incertidumbre bloquea efectos |
| canExecute, extraCost | Permiso efectivo y costo incremental garantizado para la operación. Solo true y cero habilitan efectos |
| provider, model | Identidad efectiva observada. Al consumir una respuesta corresponde a quien la produjo |
| contentDigest | Huella opaca del contenido inmutable de send, calculada y verificada por el consumidor. create solo crea la sesión vacía |
| effect | Recibo del efecto pendiente, correlacionado por operationId y fingerprint |
| inboxDrained | true solo tras verificar que se agotó la consulta posterior a una respuesta rechazada |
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
  generation: checkpoint.generation,
  attempt: checkpoint.attempt,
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

Un evento correlacionado inaceptable se registra una vez como `reply-rejected`
con su ID y código, y avanza el cursor. Se puede liberar tras una nueva consulta
vacía o en la misma observación de un rechazo, nuevo o repetido, con inboxDrained verificado. Si el
envío aún figura pendiente, hace falta conciliar su recibo. La mera ausencia
en la bandeja de respuestas no descarta un envío encolado.

Las decisiones usan motivos cerrados y los mismos campos de correlación del
ejemplo. `deny / permission-denied` exige un grant deny. `close / owner-stop`
exige un grant close. `close / global-timeout` exige el vencimiento global.
Aplican también al preparar la sesión y en await-authorization. Con actividad
o efectos inciertos, el cierre registra la decisión y deja un conflicto con
la evidencia necesaria para resolución humana. Un recibo de entrega o un
mensaje tardío válido se procesa antes de decidir el cierre. La entrega
posterior al cierre se diagnostica con `late-after-close` cuando el run
ya está limpio. Si queda una compensación pendiente, esta conserva prioridad.

Una liberación o cierre seguro registra `aborted`. Una denegación segura
registra `denied`. El núcleo añade al
historial el motivo, evidenceRefs, identidad del mensaje y participante, SHA
solicitado y observado, estado de sesión, ausencia de entrega y tiempos.
Conserva los grants, el ciclo y la evidencia previa. La primera transición
solo libera la espera. Si hay un checkout confirmado, la siguiente observación
corresponde al revisor para restaurar su ref bajo el grant original. Esta
decisión carece de efectos sobre la ejecución del agente y de autoridad para
aprobar, enviar mensajes, crear sesiones o cancelarlas.

## Ejecución y recuperación del consumidor

1. Reservar runId una sola vez, vinculándolo a configDigest y al registro
   persistido. Una colisión con otra configuración se rechaza. Cargar el
   checkpoint y consultar estado, entrega y respuestas pendientes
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
   La generación identifica un efecto lógico dentro de runId. fingerprint
   es SHA-256 del descriptor JSON con claves ordenadas, incluidos generación,
   acción, destinatario, revisión, ref esperada, destino, modelo/proveedor y
   contentDigest según la acción. Guardar y comparar la huella junto a la
   clave. Una misma clave con otro contenido se rechaza. Un reintento del
   efecto pendiente conserva exactamente el comando. Otra adquisición o
   compensación recibe una nueva generación. Ante dos escritores solo el que
   ganó el CAS puede despachar. El backend debe deduplicar atómicamente con
   el efecto o permitir conciliar su resultado antes de repetir.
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

El recibo tiene forma cerrada `{ operationId, fingerprint, status }`.
`applied` confirma el efecto y se contrasta con la ref para checkout y restore.
`refused` y `failed` certifican rechazo o fallo definitivo sin efectos
parciales. Un backend con resultado parcial devuelve `unknown`. Un recibo
omitido mantiene la incertidumbre. Una respuesta autenticada para ese envío
también acredita entrega. Tras dos intentos sin confirmación se requiere
conciliación. Un recibo malformado o de otra operación devuelve
`invalid-effect-receipt` y requiere corregir la observación antes de volver a invocar.

Solo para `refused`, el motivo opcional `withdrawn-before-dispatch` certifica
que el driver retiró la intención de la cola de forma durable e impidió todo
despacho futuro de esa clave. Esta prueba permite sustituir la intención.
Una sesión ausente, una ref coincidente o el silencio del backend por sí solos
no acreditan esa retirada.

Si el checkout sustituto apunta al mismo destino y la ref llega antes del recibo,
el núcleo conserva la intención hasta su plazo de ACK o el límite global.
Solo el recibo `applied` del sustituto y la ref exacta confirman esa ocupación.
Un recibo `unknown` en esa ref, otro destino o el vencimiento de la espera
requieren conciliación humana. Una observación de otro workspace se descarta.

Los únicos comandos son create (misma identidad ausente), send, checkout
(detached al SHA exacto) y restore. Cada comando incluye expectedRef,
observedSha, extraCostLimit y operationId. El driver comprueba que una rama
original siga señalando al SHA registrado antes de restaurar y que el checkout
aún pertenezca a esta operación. Ante conflicto devuelve control al operador.
El checkpoint guarda el destino de checkout en pending. checkedOutRef representa
el último checkout confirmado por recibo y observación exacta. Si tras una
interrupción aún se observa la ref de partida, el reintento conserva operationId.
Cuando falte autorización para el siguiente SHA, el revisor compensa el checkout
confirmado bajo su grant de restore original. En ese comando sha identifica
la revisión del checkout que se libera y observedSha la cabeza actual de la tarea.
El destino de restore es occupationRef, capturada al entrar en la ocupación
actual. Al despachar checkout, el driver verifica que tanto checkout como
restore estén autorizados en ese instante y guarda la intención junto al
checkpoint. Tras el recibo, el par checkedOutRef y occupationRef del revisor
registra el único movimiento inverso autorizado para esa ocupación del run.
Aunque venza el grant, ese restore sigue disponible si el historial conserva
el permiso del SHA ocupado y el driver verifica propiedad, ref y permisos
efectivos al ejecutar. El recibo de restore consume la reserva. Cada nuevo
checkout, create o send requiere sus propios permisos vigentes.
originalReviewerRef conserva la primera ref histórica. Después de
liberar el workspace, una nueva adquisición captura su ref limpia vigente. En
await-authorization se conserva el ciclo con su evidencia y se retoma al agregar
el grant aplicable. Si falta la sesión, crearla requiere además `create` para el
SHA actual. Con la ausencia confirmada, `restore` opera sobre el workspace del
revisor bajo el permiso de restauración previo. El driver verifica en el punto
del efecto que el workspace esté libre, que la ref y la revisión coincidan y
que se cumplan las demás precondiciones. El driver nunca fuerza un checkout, cancela
sesiones, sobrescribe cambios ni hace push.

Una ref ambigua, una contradicción entre recibo y checkout, un restore
rechazado o un efecto incierto que agotó los intentos pueden requerir
intervención. En handoff el resultado es conflict y se conserva la intención
pendiente si existe. El operador bloquea nuevos despachos para esa generación,
concilia el recibo y el estado real del workspace, y registra la resolución
con evidencia en su ámbito. Una operación posterior requiere nueva autoridad
y un nuevo run. El resultado terminal del padre se conserva. Los cambios de
revisión durante una espera dan `revision-moved` o `timeout`. Un dictamen
sobre una revisión que perdió vigencia da `stale`.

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
