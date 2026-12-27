export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public headers?: Record<string, string>,
  ) {
    super(message);
  }
}
export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, "VALIDATION_ERROR", message, details);
export const forbidden = (message = "You do not have access to this resource") =>
  new ApiError(403, "FORBIDDEN", message);
export const notFound = (what: string) => new ApiError(404, "NOT_FOUND", `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) =>
  new ApiError(409, code, message, details);

export const log = (level: "info" | "warn" | "error", msg: string, extra: object = {}) =>
  console[level](JSON.stringify({ at: new Date().toISOString(), level, msg, ...extra }));
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
