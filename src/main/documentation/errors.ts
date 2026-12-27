import { ZodError } from "zod"
import { PlanRequired } from "../../shared/plans"

/** Only use with fixed guidance or labels from the built-in collection catalog. */
export class DocumentationError extends Error {}

/** Filesystem, token, storage and parser errors can contain private paths or tenant data. */
export async function documentationAction<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof DocumentationError || error instanceof PlanRequired) throw error
    if (error instanceof ZodError) throw new Error("Check the tenant, source and report options.")
    if (error instanceof DOMException && error.name === "AbortError") throw new Error("Documentation cancelled.")
    if (error instanceof DOMException && error.name === "TimeoutError") throw new Error("Report timed out. Select fewer sections or a shorter period.")
    if ((error as NodeJS.ErrnoException)?.code === "ENOSPC") throw new Error("There is not enough space to save this report.")
    throw new Error("Unable to prepare the report. Check the tenant's plan, storage access and destination.")
  }
}
