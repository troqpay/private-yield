export class PrivatePayError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PrivatePayError";
    this.code = code;
  }
}
