# Synthetic image-intake fixtures

`session-capture.png.base64` decodes to a generated PNG containing only the
text `BRIX SESSION IMAGE 42`. It was created for Brix contract tests with a
white background and a local system font; it does not come from a consumer,
work session, product, or production dataset.

Tests decode it only into their own temporary directory. The repository keeps
the base64 source so the fixture remains reviewable as an explicitly synthetic
asset and does not require an image-generation dependency at test time.
