import type { GitHubClient, GraphQLResponse, RestRequest, RestResponse } from "./client";

export interface FetchClientOptions {
  /** Held in this closure only. It never reaches the port, a log or an error text. */
  token: string;
  apiBase?: string;
  /** Injected in tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 30_000;

async function parseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The live transport. It is not used by the unit tests; the tests inject a fake. */
export function createFetchGitHubClient(o: FetchClientOptions): GitHubClient {
  const base = (o.apiBase ?? "https://api.github.com").replace(/\/$/, "");
  const doFetch = o.fetch ?? fetch;

  const headers = (hasBody: boolean): Record<string, string> => ({
    Authorization: `Bearer ${o.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "factory-client",
    ...(hasBody ? { "Content-Type": "application/json" } : {}),
  });

  return {
    async rest(req: RestRequest): Promise<RestResponse> {
      const url = new URL(base + req.path);
      for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, String(v));
      const init: RequestInit = {
        method: req.method,
        headers: headers(req.body !== undefined),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      };
      if (req.body !== undefined) init.body = JSON.stringify(req.body);
      const res = await doFetch(url, init);
      return { status: res.status, data: await parseBody(res) };
    },

    async graphql(query: string, variables: Record<string, unknown> = {}): Promise<GraphQLResponse> {
      const res = await doFetch(`${base}/graphql`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // A GraphQL error comes back with 200 and an `errors` list. Any other status is a transport failure.
      if (res.status < 200 || res.status > 299) throw new Error(`GitHub GraphQL HTTP ${res.status}`);
      return (await parseBody(res)) as GraphQLResponse;
    },
  };
}
