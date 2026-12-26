/** The transport. The adapter never calls fetch itself; a client holds the token. */
export interface RestRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number>;
  body?: unknown;
}

/** Resolves for each HTTP status. Rejects only for a network failure. */
export interface RestResponse {
  status: number;
  data: unknown;
}

/** GraphQL variables are always passed in `variables`, never inlined into the query. */
export interface GraphQLResponse {
  data?: unknown;
  errors?: { message: string }[];
}

export interface GitHubClient {
  rest(req: RestRequest): Promise<RestResponse>;
  graphql(query: string, variables?: Record<string, unknown>): Promise<GraphQLResponse>;
}
