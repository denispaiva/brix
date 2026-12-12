export class ImageIntakeError extends Error {
  constructor(code, message, { exitCode = 1, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ImageIntakeError';
    this.code = code;
    this.exitCode = exitCode;
  }
}
