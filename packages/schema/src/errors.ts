/** Error thrown when a schema definition cannot be emitted as valid SQL. */
export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaError';
  }
}
