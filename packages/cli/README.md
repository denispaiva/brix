# @denispaiva/brix-cli

CLI de gobernanza del ecosistema Vibe Coding: scoring de tooling contra una
matriz de 100 puntos, specs ejecutables, graduación por `git subtree`, intake
de imágenes de sesiones de trabajo y scaffolding de CI.

Brix no se publica en npm. Desde un clon del repositorio:

```bash
npm install --global ./packages/cli
brix
```

Requiere Node.js 24 o superior. `brix tool score` y `brix idea` necesitan una
API key de Gemini en `GEMINI_API_KEY`.

## Image intake

La interfaz portable exige imagen, propósito y driver explícitos:

```bash
brix image intake \
  --input ./captura.png \
  --purpose 'extraer el código de error' \
  --fields code \
  --driver /ruta/al/clon/packages/cli/image-intake/drivers/macos-vision.mjs \
  --context-stage unknown
```

Markdown es la salida predeterminada; `--format json` devuelve el resultado
canónico. `--out <ruta>` crea un archivo privado sin sobrescribir y
`--cache-dir <ruta>` reutiliza solo resultados completos. Configuración no
secreta: `--driver-config <json>`. Secretos: `--secret nombre=VARIABLE`.
Drivers que declaren red requieren `--allow-network`; `--max-wait <segundos>`
limita la operación completa.

El driver macOS Vision incluido es opcional, admite PNG/JPEG y necesita
`xcrun swift`; no es un default. El motor no depende de macOS, MarkItDown,
Tesseract, Blends o Cellar y no descubre ninguno de ellos.

`--context-stage` acepta `pre_attach`, `post_attach` o `unknown`. Esta CLI no
intercepta adjuntos: solo un host que sustituya la imagen antes de construir
contexto puede medir ahorro en la primera llamada. Ninguna etapa demuestra por
sí sola un porcentaje de tokens ahorrados.

La documentación completa, con flags, configuración por proyecto y la matriz
de scoring, está en el [README del repositorio](https://github.com/denispaiva/brix#readme).

Licencia MIT.
