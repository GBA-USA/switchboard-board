export class BadPathError extends Error {
  readonly status = 400;
  readonly part: string;

  constructor(part: string) {
    super("bad path encoding");
    this.part = part.length > 200 ? part.substring(0, 200) : part;
    Object.setPrototypeOf(this, BadPathError.prototype);
  }
}

export function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch (e) {
    if (e instanceof URIError) {
      throw new BadPathError(part);
    }
    throw e;
  }
}

export function isBadPath(e: unknown): e is BadPathError {
  return e instanceof BadPathError;
}
