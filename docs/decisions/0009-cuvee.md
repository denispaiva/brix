# 0009 — Núcleo v1 de Cuvée: optimización de recursos de IA como capacidad de Brix

- Fecha: 2026-12-15
- Autoridad: Denis Paiva (Owner)
- Estado: aceptada en nombre, alcance e implementación, que el Owner aprobó el 2026-12-15. No autoriza producción, despliegue, merge ni la activación de `auto`: cada una exige una decisión propia del Owner.
- Origen: pedido del Owner del 2026-12-15 en chat con Claude Code: «Implementá el núcleo v1 de Cuvée en Brix». Autorizó el relevamiento, la implementación en una rama independiente, la documentación y el ADR, adaptadores y contratos, pruebas locales, simulación y replay offline, commit, push y PR, con USD 0 incremental. No autorizó API paga, overage, credenciales, servicios persistentes, despliegue, merge ni activación de auto. Precedentes: VCX-D076 (el resolver, la política de enrutamiento y el catálogo son capacidad de Brix; la regla es de Blends) y el [registro 0008](0008-frontera-blends-brix.md).

## Qué decide este registro

1. **Cuvée es el nombre de la capacidad técnica** que calcula recomendaciones de proveedor, agente, modelo y esfuerzo a partir de telemetría, catálogo y política. Vive en `packages/cli/cuvee/`. Barenboim conserva la regla de sesión, los valores de política y la orquestación.
2. **Contratos versionados** `cuvee.telemetry.v1`, `catalog.v1`, `policy.v1`, `request.v1`, `recommendation.v1`, `outcome.v1`, `ledger.v1`, `export.v1` y `scenarios.v1`, descritos en la [documentación de la capacidad](../cuvee.md). Separan suscripción, tokens, créditos, costo real, costo equivalente, capacidad incluida, capacidad adicional y límites por modelo, más el ritmo histórico de consumo y la proyección de agotamiento, con estados `known`, `unknown`, `unavailable` y `stale`.
3. **Compuertas antes del puntaje:** seguridad, privacidad, permisos, costo y capacidad. Un costo desconocido nunca se trata como cero, y un dato desconocido nunca puntúa mejor que uno conocido.
4. **Ponderación aprobada por el Owner:** capacidad 30, presión/renovación 20, aptitud 20, calidad 15, continuidad 10 y disponibilidad/latencia 5, sobre las 16 categorías semánticas que el Owner indicó.
5. **`auto` desactivado de forma fija** en v1 (`AUTO_ENABLED = false`). Ningún campo de entrada lo habilita.
6. **Puertos explícitos:** adaptadores puros para la status line oficial de Claude Code (fuente parcial), carga manual y fixtures. OpenAI y las APIs administrativas de ambos proveedores quedan `unavailable`.
7. **Registro, conciliación, fallback y export** como funciones puras, sin efectos sobre orquestadores. Reutiliza `digest` e `id` de `agent-coordination.v1` en vez de duplicarlos.

## Cómo cumple la frontera del registro 0008

- **Funciona fuera de Blends:** no importa nada de Solera ni de VCX y no descubre rutas. La prueba `tests/cuvee/boundaries.test.mjs` lo comprueba sobre el código.
- **No conoce productos:** catálogo, política e instantáneas llegan por argumento o archivo explícito.
- **Mecanismo, no decisión:** la política embebida es un default reemplazable (flag > `cuvee.policyPath` > embebida), como `default-scoring-policy.json` en el registro 0003.
- **Segundo consumidor:** VCX-D076 ya asignó el resolver a Brix. El Owner declara como consumidores a Barenboim, Crianza y Mirador; ninguno integra Cuvée todavía. La restricción de la Fase 1 citada en 0008 vencía el 2026-10-25.

## Alternativas consideradas

- **Extender `agent-coordination.v1`:** se descartó porque coordina efectos por SHA y la recomendación es previa y sin efectos. Mezclarlas obligaría a versionar el checkpoint por una necesidad ajena. Cuvée reutiliza sus primitivas.
- **Reutilizar el motor de scoring de tooling:** se descartó porque sus factores, bandas y registro de decisiones humanas son de otro dominio.
- **Portar el resolver del precursor tal cual:** se descartó porque depende de `role-matrix.json`, de alias del catálogo privado y del acta de la instancia. Se tomó solo la taxonomía pública como default.
- **No intervenir y mantener Barenboim como regla consultiva sin código:** es viable y no cuesta nada. Pierde la telemetría estructurada, la identidad de decisión y el export para aprendizaje, que el Owner pidió.

## Supuestos que requieren al Owner

La ponderación y las categorías ya no son supuestos: las fijó el Owner el 2026-12-15. Quedan estos:

- La clase y el esfuerzo por defecto de cada categoría.
- Cómo se calculan los factores aprobados: presión/renovación como cobertura hasta el reinicio (proyección, ritmo o reparto de tiempo, en ese orden) y disponibilidad/latencia como selección confirmada más una escala de latencia.
- Que la revisión independiente use `request.current` como autor y descarte al mismo modelo, no al mismo proveedor.
- La forma de entrada de Mirador, que no figura en fuentes accesibles.
- Llevar `spend_limit` del gateway a capacidad adicional: es una estimación, no un importe facturado.

## Huecos conocidos

- La simulación valida 25 escenarios sintéticos y distingue la ponderación aprobada de la uniforme y de dos alternativas, pero no demuestra que sea óptima. Para calibrarla hacen falta resultados reales etiquetados.
- No hay fuente soportada de uso de Codex; su telemetría queda `unavailable` o `manual`.
- Ninguna fuente soportada informa ritmo, proyección ni límites por modelo: hoy solo llegan por carga manual o fixture.
- Brix no tiene puertos de autenticación ni de salud de proveedores u orquestadores; esos casos se prueban como fallo cerrado con estado declarado por el consumidor.
- El núcleo no persiste: la deduplicación depende del compare-and-swap del consumidor.

## Qué no decide este registro

- No integra la rama, no publica el paquete y no activa `auto`.
- No cambia la regla de sesión de Barenboim, el catálogo vigente ni sus pisos en VCX o en Solera.
- No instala comandos de status line, hooks ni servicios, ni lee credenciales, cookies o estado local de aplicaciones.
- No registra Cuvée en el vocabulario ni en la matriz de tooling de VCX; eso corresponde a VCX.
