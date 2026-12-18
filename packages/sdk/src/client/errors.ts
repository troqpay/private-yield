export class UmbuError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "UmbuError";
    this.code = code;
  }
}
