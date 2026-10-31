/**
 * Ambient declaration the MCP SDK's published `.d.ts` files rely on.
 *
 * `@modelcontextprotocol/sdk` references the DOM global `HeadersInit` in its transport types, but
 * this server compiles with `lib: ["ES2023"]` + `@types/node` (no DOM) and must not enable
 * `skipLibCheck`. `@types/node` already provides the runtime `Headers` class, so `HeadersInit` is
 * declared here in terms of it, matching the Fetch standard's definition.
 *
 * @see https://fetch.spec.whatwg.org/#typedefdef-headersinit
 */
type HeadersInit = [string, string][] | Record<string, string> | Headers;
