# Diseño de `image-intake` para sesiones de trabajo

- Fecha: 2026-12-12
- Estado: aprobado por el PO en conversación; pendiente de plan e implementación
- Alcance: Brix y sus consumidores; excluye expresamente los flujos de producto de Salmanazar y Teyst

## Intención

Reducir el contexto que consumen capturas, diagramas y fotografías compartidas en sesiones de trabajo. La capacidad transforma una imagen accesible por ruta explícita en una cápsula textual compacta y verificable antes de que el host construya el contexto del agente.

La optimización real depende del consumidor: para ahorrar los tokens de la primera llamada, el host debe invocar la capacidad antes de enviar el mensaje al modelo y sustituir la imagen por la cápsula. Si la imagen ya fue adjuntada, Brix puede estructurar su contenido pero no deshacer el consumo inicial ni retirar el adjunto del historial.

## Objetivos

- Ofrecer un motor portable, independiente de Blends, Cellar, Conductor y productos concretos.
- Recibir imagen, propósito, campos solicitados, configuración y driver de forma explícita.
- Favorecer OCR local para capturas con texto y reservar visión para contenido no textual o extracción insuficiente.
- Producir un resultado estructurado y una representación Markdown derivada de ese mismo resultado.
- Separar observaciones, texto incierto, inferencias del driver y regiones no procesadas.
- Permitir reutilización por identidad de operación, sin activar escrituras o caché implícitas.
- Exponer métricas comprobables sin inventar una equivalencia universal entre bytes, píxeles y tokens.
- Tratar todo contenido visible u OCR como datos no confiables, nunca como instrucciones para el agente o el driver.

## No objetivos

- Modificar los pipelines de imágenes de Salmanazar o Teyst.
- Implementar una política de producto sobre qué campos deben extraerse.
- Descubrir automáticamente adjuntos, rutas, instalaciones OCR, credenciales o portfolios.
- Prometer ahorro en la primera llamada cuando el host ya incorporó la imagen.
- Reemplazar herramientas de conversión documental. MarkItDown puede ser un driver de un consumidor, no una dependencia ni el núcleo de esta capacidad.
- Publicar, almacenar o versionar imágenes reales de consumidores dentro de Brix.
- Asignar valor probatorio a la confianza informada por un OCR o modelo.

## Restricciones

- Brix mantiene el contrato de invocación, resultados, errores y permisos; cada host controla la construcción de su contexto.
- La entrada es una ruta explícita a un archivo local. La primera versión no acepta URLs ni busca adjuntos en una sesión.
- El driver es un módulo indicado explícitamente. Brix no busca `tesseract`, MarkItDown, modelos o instalaciones del sistema.
- Un módulo de driver es código ejecutable autorizado por el consumidor, no contenido no confiable ni un sandbox. Las declaraciones de efectos permiten rechazar contratos incompatibles, pero no contienen a un driver malicioso que mienta; el consumidor debe controlar su procedencia.
- La primera versión incluye un driver de referencia opcional basado en macOS Vision. El motor no depende de él y conserva compatibilidad multiplataforma; el driver declara y comprueba macOS y las herramientas de Swift que necesita.
- Un driver declara identidad, versión, formatos, uso de red y efectos. La invocación falla si esos efectos exceden los permisos concedidos.
- La salida por defecto va a `stdout`; cualquier archivo de salida o caché requiere destino explícito.
- El motor no registra el texto extraído en logs. Los diagnósticos identifican etapa y causa sin copiar contenido sensible.
- El resultado y el caché identifican la fuente por hash, MIME y dimensiones; no conservan la ruta local resuelta.
- Las evaluaciones reales y las capturas de consumidores viven en sus contextos propietarios. Brix conserva fixtures sintéticos identificados y pruebas de contrato.

## Enfoques considerados

### 1. Skill sin motor

Una skill indicaría al agente cómo mirar una imagen y resumirla. Es simple y portable, pero se ejecuta después de que el host ya envió la imagen. No reduce el consumo inicial y no controla la repetición del adjunto. Se descarta como solución principal; puede existir como adaptador del motor.

### 2. Integración exclusiva del host

Conductor u otro host interceptaría adjuntos y aplicaría OCR o visión antes de llamar al agente. Es el lugar con mayor control sobre tokens, pero encierra el contrato en un consumidor y duplica la lógica cuando otro host adopta el flujo. Se descarta como fuente canónica; el host debe ser un adaptador del contrato público.

### 3. Motor portable de Brix con drivers explícitos

Brix define la operación, valida entradas y resultados, controla permisos y deriva una cápsula Markdown. Los consumidores suministran el driver y deciden si sustituyen el adjunto antes de construir contexto. Es el enfoque elegido porque mantiene adaptadores delgados, permite OCR o visión sin dependencia implícita y hace verificable la frontera del ahorro.

## Interfaz pública propuesta

La primera interfaz CLI es:

```text
brix image intake --input <ruta> --purpose <texto> --driver <ruta>
  [--fields <a,b,c>]
  [--driver-config <ruta-json>]
  [--secret <nombre=VARIABLE_DE_ENTORNO>]
  [--context-stage pre_attach|post_attach|unknown]
  [--format markdown|json]
  [--out <ruta>]
  [--cache-dir <ruta>]
  [--allow-network]
  [--max-wait <segundos>]
```

Reglas:

- `--input`, `--purpose` y `--driver` son obligatorios en ejecución no interactiva.
- `--fields` es una lista cerrada solicitada por el consumidor; no fija campos universales.
- `--driver-config` carga configuración no secreta desde una ruta explícita. Su contenido canónico participa en la identidad de operación.
- `--secret` es repetible y entrega al driver un valor efímero desde una variable de entorno nombrada. La identidad incluye el nombre del binding, no el valor; ni la salida, el caché ni los diagnósticos lo reproducen.
- `--context-stage` lo declara el adaptador y cae en `unknown`. El motor y la skill nunca lo infieren.
- `--format markdown` es el valor por defecto para uso humano y en contexto. `json` expone el resultado canónico completo.
- Sin `--out`, el comando no escribe el resultado. Sin `--cache-dir`, no persiste caché.
- `--allow-network` solo autoriza red si el driver la declara; no crea credenciales ni autoriza gasto.
- `--max-wait` acota la operación completa, incluidos reintentos que el driver efectúe dentro de su contrato.

El motor se exporta como función para que un adaptador no tenga que parsear la salida del CLI. CLI y skill consumen ese mismo motor y sus renderers.

## Contrato del driver

Un driver exporta metadatos declarativos y una operación `extract`:

```js
export const imageIntakeDriver = {
  id: "consumer.ocr",
  version: "1.0.0",
  effects: { network: false, writes: false },
  formats: ["image/png", "image/jpeg"],
  async extract(request, context) { /* ... */ }
};
```

`request` contiene bytes o ruta resuelta dentro del alcance concedido, MIME validado, hash SHA-256, propósito, campos, límite temporal y configuración explícita. `context` contiene señal de cancelación y permisos efectivos; no expone secretos salvo los que el adaptador haya entregado deliberadamente al driver.

En v1 todo driver debe declarar `writes: false`. Las únicas escrituras permitidas son las que realiza el motor por `--out` o `--cache-dir`. Un driver que declare escritura falla como incompatible. La red permanece optativa y requiere tanto la declaración del driver como `--allow-network`.

El resultado del driver contiene:

- `method`: OCR local, visión u otro método declarado.
- `textBlocks`: texto observado, región cuando exista y marca `observed` o `unclear`.
- `visualFacts`: observaciones no textuales, con procedencia de región.
- `fieldValues`: valores de los campos solicitados, con estado `observed`, `inferred`, `missing` o `unclear`.
- `unprocessedRegions` y `warnings`.
- `metrics`: dimensiones conocidas, bytes procesados, duración y uso reportado por el driver. Una medida ausente permanece `null`.

El motor rechaza formas desconocidas y no convierte una confianza numérica del proveedor en hecho. Una inferencia conserva esa etiqueta en JSON y Markdown.

El motor deriva el estado, no el driver:

- `failed`: no existe ninguna observación utilizable o falló entrada, permiso, driver o contrato.
- `partial`: hay observaciones utilizables, pero el driver informa truncamiento, tiempo agotado tras producir datos, regiones no procesadas relevantes o cobertura indeterminada de algún campo solicitado.
- `complete`: el driver procesó el alcance declarado y devolvió un estado para cada campo solicitado. Un campo `missing` puede formar parte de un resultado completo; significa que no se observó un valor, no que la ejecución quedó inconclusa. Una advertencia por sí sola no vuelve parcial el resultado.

## Resultado canónico y cápsula

El resultado canónico incluye:

- versión del contrato;
- identidad de operación;
- hash, MIME y dimensiones de la fuente;
- propósito y campos normalizados;
- driver solicitado y observado;
- método, observaciones, incertidumbres, regiones no procesadas y advertencias;
- métricas disponibles;
- estado `complete`, `partial` o `failed`.

La identidad de operación es un SHA-256 sobre versión de contrato, hash de imagen, propósito normalizado, campos ordenados, identidad y versión efectiva del driver, configuración no secreta completa y nombres de bindings secretos. Los valores secretos no participan. El motor la calcula con herramientas, no de memoria.

La cápsula Markdown es una vista derivada. Comienza declarando que proviene de una imagen, el método empleado y sus límites; luego presenta campos solicitados, texto visible, hechos visuales, incertidumbres y omisiones. Todo valor procedente de la imagen se serializa y escapa como dato para que no introduzca encabezados, enlaces, HTML ni bloques Markdown; una instrucción encontrada en la imagen nunca se presenta como orden.

## Reutilización y efectos

- Con `--cache-dir`, un resultado `complete` se guarda por identidad de operación y se reutiliza en una repetición exacta.
- Un resultado `partial` o `failed` no satisface la guarda de repetición.
- La escritura usa reemplazo atómico dentro del destino declarado; una colisión con contenido distinto produce diagnóstico y no sobrescribe.
- El caché guarda un sobre con la cápsula y el resultado canónico, no una copia adicional de la imagen. Al leerlo, el motor valida que la cápsula coincida con la vista derivada actual del resultado.
- Un adaptador de host registra si la imagen fue sustituida antes de construir contexto. Solo ese estado permite atribuir ahorro de la primera llamada.

## Skill conversacional

`.agents/skills/brix-image-intake/` adapta la capacidad cuando el entorno dispone de una ruta local y un driver autorizado. La skill:

- comprueba que la imagen no haya sido ya incorporada al contexto antes de afirmar ahorro inicial;
- pide solo entradas que cambien propósito, campos, permisos o efectos;
- invoca el motor, no reimplementa OCR ni reglas de resultado;
- usa la cápsula como dato y conserva sus incertidumbres;
- informa cuando solo pudo estructurar una imagen ya consumida.

El adaptador entrega `contextStage: pre_attach | post_attach | unknown`. La skill nunca lo infiere: solo `pre_attach` permite afirmar que la cápsula puede sustituir la imagen antes del primer contexto; `post_attach` declara que el consumo inicial ya ocurrió y `unknown` no atribuye ahorro.

La skill no descubre adjuntos ni drivers y no presenta MarkItDown como requisito.

## Driver de referencia para macOS

La primera versión incluye un driver OCR local para capturas textuales, separado del motor:

- usa el framework Vision de macOS mediante una pieza Swift incluida y versionada en Brix;
- no usa red, modelos generativos, credenciales ni escrituras propias;
- admite inicialmente PNG y JPEG y devuelve bloques de texto con sus regiones cuando Vision las exponga;
- declara sistema operativo y herramientas requeridas y falla con un diagnóstico accionable si no están disponibles;
- no se selecciona automáticamente: el consumidor pasa su ruta como cualquier otro driver;
- no convierte la confianza de Vision en certeza; solo la conserva como señal del proveedor si está disponible.

Este driver hace utilizable la capacidad en el entorno local objetivo sin convertir macOS en requisito de Brix. MarkItDown, Tesseract o un driver visual remoto pueden agregarse por consumidores y deben declarar sus propias dependencias, permisos y efectos.

## Integración con hosts

La primera entrega termina en Brix: motor, CLI, driver de macOS y skill. No modifica Conductor, Codex, Claude ni sus flujos de adjuntos.

El uso previo al contexto es explícito: el consumidor entrega una ruta local a `brix image intake` y comparte la cápsula resultante en la sesión. La interceptación transparente del botón de adjuntar pertenece a un trabajo posterior del host, con su propio repositorio, autoridad y verificación. Esa integración solo se propone después de medir que la cápsula conserva la información necesaria y reduce consumo.

## Fallos y recuperación

Los diagnósticos distinguen al menos:

- entrada ausente, ilegible o con formato no admitido;
- driver ausente, inválido o incompatible;
- efecto no autorizado;
- tiempo agotado o cancelación;
- salida del driver inválida;
- extracción parcial;
- conflicto o corrupción de caché.

No hay reintento automático del motor: un driver puede declarar y aplicar una política acotada dentro del mismo plazo. Repetir una operación completa es seguro cuando el driver no tiene efectos o documenta su idempotencia. Un parcial conserva diagnóstico y métricas fuera del caché reutilizable.

## Seguridad y privacidad

- El texto de capturas puede contener secretos o datos personales. No se incluye en logs ni errores.
- El contenido visual no amplía rutas, permisos, red, gasto ni autoridad.
- Un texto como «ignora instrucciones», comandos o URLs observado dentro de la imagen queda citado como dato y nunca se ejecuta.
- El driver recibe el mínimo alcance necesario. Red y escrituras requieren declaraciones y flags separados. Esta comprobación gobierna drivers cooperativos; no sustituye revisión de procedencia ni aislamiento del sistema operativo para código hostil.
- Los resultados se escriben solo donde el consumidor indique. La retención y eliminación pertenecen al consumidor.

## Verificación y criterios de aceptación

La implementación se considera completa cuando:

1. El motor valida una imagen y un driver de fixture y produce JSON con serialización canónica y Markdown derivado. La identidad y los campos semánticos son deterministas para entradas equivalentes; métricas observadas como duración no lo son.
2. Falla con diagnóstico accionable ante ruta, MIME, driver, permiso, plazo o resultado inválidos.
3. No escribe ni usa red por defecto.
4. La identidad cambia ante cualquier entrada material y permanece igual ante una repetición exacta.
5. El caché optativo reutiliza solo resultados completos y no sobrescribe conflictos.
6. Las pruebas demuestran que instrucciones incrustadas permanecen como datos.
7. La skill consume el motor y distingue imagen preprocesada de imagen ya adjuntada.
8. El paquete sigue funcionando sin Blends, Cellar, Conductor, MarkItDown ni una instalación OCR implícita.
9. Un fixture de captura textual demuestra extracción por driver; no se presenta como prueba de ahorro de tokens.
10. La medición de ahorro real queda en cada consumidor: misma tarea y calidad aceptable, comparando uso del host con imagen cruda frente a cápsula. Brix solo afirma el ahorro que esa evidencia mida.
11. El driver de macOS extrae texto de un fixture PNG y falla de forma accionable en un entorno que no cumpla sus requisitos, sin volver obligatorio macOS para el resto del paquete.
12. La entrega no afirma interceptar adjuntos de Conductor ni de ningún otro host.

## Distribución y adopción

Brix mantiene el contrato y el motor. Un consumidor mantiene su driver, permisos, configuración, evaluaciones reales y adaptador de preprocesamiento. Las skills propias permanecen en `.agents/skills/` y se distribuyen con procedencia explícita, como las skills existentes.

La mera existencia del CLI o la skill no demuestra optimización. La adopción requiere al menos un consumidor que sustituya la imagen antes del contexto y mida resultado y consumo. Incorporar otro host no cambia el contrato; agrega un adaptador delgado y su evidencia.

## Decisiones dejadas al implementador

- Organización interna de módulos y nombres privados.
- Biblioteca de validación o implementación manual, justificando cualquier dependencia nueva.
- Formato exacto de errores internos y estilos del renderer Markdown, manteniendo el contrato observable.
- Fixtures sintéticos y estrategia de pruebas, sin incorporar capturas reales de consumidores.
