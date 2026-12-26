export interface EgressRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
}

export interface EgressResponse {
  status: 200 | 403;
}

/** Forwards only allowed method and path pairs to the model endpoint. It adds no key. */
export interface Egress {
  handle(r: EgressRequest): Promise<EgressResponse>;
}
