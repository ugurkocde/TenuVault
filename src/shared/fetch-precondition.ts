/** The transport refused the request before dispatch. Works across module and process boundaries. */
export function fetchPrecondition(error: unknown): { message: string } | undefined {
  const seen = new Set<object>()
  while (error && typeof error === "object" && !seen.has(error)) {
    if ("name" in error && error.name === "FetchPreconditionError" &&
      "message" in error && typeof error.message === "string") return { message: error.message }
    seen.add(error)
    error = "cause" in error ? error.cause : undefined
  }
}
