export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs = 15000,
): Promise<T> {
  const timeoutSignal =
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const combinedSignal =
    signal && timeoutSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeoutSignal])
      : (signal ?? timeoutSignal);
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: combinedSignal,
  }).catch((cause) => {
    if (
      signal?.aborted &&
      cause instanceof Error &&
      cause.name === "AbortError"
    )
      throw cause;
    throw new ApiError("NETWORK_ERROR", "Connection interrupted. Please retry.", 0);
  });
  const data = await response.json().catch(() => null);
  if (!response.ok)
    throw new ApiError(
      data?.error?.code || "NETWORK_ERROR",
      data?.error?.message || "The server did not respond. Please retry.",
      response.status,
    );
  if (data === null)
    throw new ApiError("NETWORK_ERROR", "Invalid server response.", 502);
  return data as T;
}
export const errorMessage = (error: unknown) =>
  error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "Please retry.";
