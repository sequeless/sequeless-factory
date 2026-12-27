/** An unexpected HTTP status, a GraphQL error on a read, or a malformed response. */
export class TrackerError extends Error {
  status?: number | undefined;

  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "TrackerError";
    if (status !== undefined) this.status = status;
  }
}

/** GitHub refused a write to the Project. The caller decides what to do; the tracker does not retry. */
export class ProjectWriteRefused extends TrackerError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, undefined, options);
    this.name = "ProjectWriteRefused";
  }
}
