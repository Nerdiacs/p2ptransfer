export class ProtocolError extends Error {
  constructor(message, code = message) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}
