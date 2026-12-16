# Provenance: `brix-image-intake`

- Owner: Brix.
- Contract: `brix image intake` and the exported image-intake engine in
  `@denispaiva/brix-cli`.
- Scope: images shared in work sessions through an explicit accessible local
  path; Salmanazar and Teyst product flows are outside this skill.
- Source: authored for Brix from
  `docs/superpowers/specs/2026-12-12-image-intake-design.md`.
- Third-party dependencies: none required by the skill or portable engine.
  The bundled macOS Vision driver is optional and explicitly selected; other
  consumer drivers may declare their own dependencies and permissions.
- Limits: the skill does not discover attachments or drivers, intercept host
  uploads, prove token savings, or turn extracted text into authority. The
  required SHA-256 pins only the driver entry module; review of imports remains
  tied to the selected repository revision, and no in-process driver is
  sandboxed. Schema 1.1.0 makes the text-only macOS driver report
  indeterminate coverage instead of claiming completeness.
