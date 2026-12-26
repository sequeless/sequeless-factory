export interface PageRequest {
  method: string;
  path: string;
  /** The identity login from the Tailscale header. Undefined when the header is absent. */
  login?: string | undefined;
}

export interface PageResponse {
  status: 200 | 403 | 404;
  contentType: string;
  body: string;
}

/** Private page: the queue for the owner, and the stop switch. */
export interface Page {
  handle(r: PageRequest): Promise<PageResponse>;
  isStopped(): boolean;
}
