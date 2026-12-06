/**
 * @file Cloudflare Workers HTTP adapter that routes native Web requests through NestJS.
 */
import { AbstractHttpAdapter } from '@nestjs/core';
import { VERSION_NEUTRAL, VersioningType } from '@nestjs/common';
import {
  wrapExpressMiddleware,
  createExpressRequest,
  createExpressResponse,
} from '../compat/express-compat.js';
import {
  wrapFastifyHook,
  wrapFastifyPlugin,
  createFastifyRequest,
  createFastifyReply,
  createFastifyLogger,
  isAsyncHook,
} from '../compat/fastify-compat.js';
import type {
  ExpressMiddleware,
  ExpressErrorMiddleware,
  ExpressLikeApp,
} from '../compat/express-compat.js';
import type { VersioningOptions, RequestMethod } from '@nestjs/common';
import type {
  CloudflareHttpServer,
  CloudflareCorsOptions,
  CloudflareStaticAssetsOptions,
} from '../interfaces/cloudflare-http-options.interface.js';
import type {
  FastifyHook,
  FastifyCompatRequest,
  FastifyCompatReply,
  FastifyPlugin,
  FastifyPluginAsync,
  FastifyLikeInstance,
  FastifyRouteHandler,
  FastifyRouteOptions,
  FastifyErrorHook,
  FastifyOnSendHook,
  FastifyHookName,
} from '../compat/fastify-compat.js';

/** Mirror of Nest's VersionValue (not re-exported from the package root). */
type VersionValue =
  string | typeof VERSION_NEUTRAL | Array<string | typeof VERSION_NEUTRAL>;

/**
 * Minimal shape of a `URLPattern` instance for `tsc`. `URLPattern` is a native
 * Workers global; only the members the adapter uses are declared.
 *
 * Optional groups that don't match are present with value `undefined` on the
 * native runtime, so the groups map is typed to allow `undefined`.
 */
interface URLPatternInstance {
  /**
   * Match a URL and return its captured path groups, or `null` on no match.
   * @param input - The URL (or URL string) to match.
   * @returns The match result, or `null` if the pattern does not match.
   */
  exec(
    input: string | URL,
  ): { pathname: { groups: Record<string, string | undefined> } } | null;

  /**
   * Test whether a URL matches the pattern.
   * @param input - The URL (or URL string) to test.
   * @returns `true` if the pattern matches.
   */
  test(input: string | URL): boolean;
}

/** Ambient declaration of the native Workers `URLPattern` constructor. */
declare const URLPattern: new (init: {
  pathname: string;
}) => URLPatternInstance;

// Promise.withResolvers (ES2024) — declared ambiently to avoid pulling the
// ESNext lib, which conflicts with @types/node's iterator typings here.
declare global {
  interface PromiseConstructor {
    withResolvers<T>(): {
      promise: Promise<T>;
      resolve: (value: T | PromiseLike<T>) => void;
      reject: (reason?: unknown) => void;
    };
  }
}

/**
 * Extended request object exposed by the Cloudflare adapter.
 *
 * It is built from a native Web `Request` and carries the Express/Fastify
 * shaped fields that Nest and the compat layers read. The compat helpers in
 * `../compat/*` operate on this type.
 */
export interface CloudflareRequest {
  /** The underlying native Web `Request`. */
  readonly raw: Request;
  readonly ip?: string;
  /** Request URL as path plus query string. */
  readonly url: string | undefined;
  /** HTTP method of the request. */
  readonly method: string;
  /** Native request headers. */
  readonly headers: Headers;
  /** Route parameters from the matched path; reassigned per matched handler. */
  params: Record<string, string | undefined>;
  /** Parsed query string, with repeated keys collected into arrays. */
  readonly query: Record<string, string | string[]>;
  /** Parsed request body, set by native body parsing. */
  body?: unknown;
  /** Raw body bytes, present when the body was read as a buffer. */
  rawBody?: Buffer;
  /** Uploaded files keyed by field name (multipart requests). */
  files: Record<string, File>;
  /** Parsed request cookies keyed by name. */
  cookies: Record<string, string>;
  /** Client IP address (from `cf-connecting-ip`), when available. */
  ip?: string;
  /** Host name derived from the request URL. */
  hostname?: string;
  /** Request protocol (always `https` on Workers). */
  protocol?: string;
  /** Whether the request used a secure connection. */
  secure?: boolean;
  /** Original request URL before any internal rewriting. */
  originalUrl?: string;
  /** Mount path the request was matched under (empty for the root app). */
  baseUrl?: string;
  /** Request path without the query string. */
  path?: string;

  /**
   * Read a request header value by name (case-insensitive).
   * @param name - Header name.
   * @returns The header value, or `null` if absent.
   */
  get(name: string): string | null;
}

/**
 * Extended response object exposed by the Cloudflare adapter.
 *
 * It buffers status, headers and body and is converted into a native Web
 * `Response` once the Nest pipeline settles. The compat helpers in
 * `../compat/*` operate on this type.
 */
export interface CloudflareResponse {
  /** Buffered HTTP status code. */
  statusCode: number;
  /** Buffered response headers. */
  headers: Headers;
  /** Buffered response body, or `null` for an empty body. */

  body?: BodyInit | null;
  /** Whether the headers have been committed. */
  headersSent: boolean;
  /** Whether a response body has been produced. */
  sent: boolean;

  /**
   * Set the status code.
   * @param code - HTTP status code.
   * @returns This response, for chaining.
   */
  status(code: number): void;

  /**
   * Set a header value, replacing any existing value.
   * @param name - Header name.
   * @param value - Header value.
   * @returns This response, for chaining.
   */
  setHeader(name: string, value: string): this;

  /**
   * Read a header value.
   * @param name - Header name.
   * @returns The header value, or `null` if absent.
   */
  getHeader(name: string): string | null;

  /**
   * Return the `Set-Cookie` header as the array Express/Node middleware expect.
   * Set-Cookie values legitimately contain commas (e.g. `Expires=Wed, 01 ...`),
   * so a comma-joined `headers.get('set-cookie')` is unparseable — callers that
   * read back accumulated cookies must use this instead.
   * @returns The accumulated `Set-Cookie` values.
   */
  getSetCookie(): string[];

  /**
   * Remove a header.
   * @param name - Header name.
   * @returns This response, for chaining.
   */
  removeHeader(name: string): this;

  /**
   * Buffer a response body, JSON-encoding plain objects and settling the
   * response.
   * @param body - Body to send.
   */

  // eslint-disable-next-line tslop/no-object-parameters -- Nest and Express allow any object as a response body
  send(body?: BodyInit | object | null): void;

  /**
   * Buffer a JSON response body and settle the response.
   * @param body - Value to serialize as JSON.
   */
  json(body: unknown): void;

  /**
   * Buffer a redirect response and settle.
   * @param url - Target location.
   * @param statusCode - Redirect status code (defaults to 302).
   */
  redirect(location: string, statusCode?: number | string): void;

  /**
   * End the response, optionally with a final body, and settle.
   * @param body - Optional final body.
   */

  end(body?: BodyInit | null): void;

  /**
   * Append a `Set-Cookie` header serialized from the name/value and attributes.
   * Mirrors Express's `res.cookie()` so `@Res()` controllers can set cookies on
   * the native response without the Express compatibility wrapper.
   * @param name - Cookie name.
   * @param value - Cookie value.
   * @param options - Cookie attributes (maxAge, httpOnly, secure, sameSite, ...).
   * @returns This response, for chaining.
   */
  cookie(name: string, value: string, options?: CookieOptions): this;

  /**
   * Append an expired `Set-Cookie` header that clears the named cookie. Mirrors
   * Express's `res.clearCookie()`.
   * @param name - Cookie name.
   * @param options - Cookie attributes (path, domain, ...) used to scope the clear.
   * @returns This response, for chaining.
   */
  clearCookie(name: string, options?: CookieOptions): this;
  /** Resolve the internal settled promise (set once a body is produced). */
  settle(): void;
}

/** Accepted values of the `SameSite` cookie attribute. */
type CookieSameSite = boolean | 'lax' | 'strict' | 'none';

/** Attributes accepted by {@link CloudflareResponse.cookie}. */
export interface CookieOptions {
  /** `Max-Age` in milliseconds (Express semantics); emitted as seconds. */
  maxAge?: number;
  /** `Expires` date. */
  expires?: Date;
  /** `Domain` attribute. */
  domain?: string;
  /** `Path` attribute (defaults to `/`). */
  path?: string;
  /** `HttpOnly` flag. */
  httpOnly?: boolean;
  /** `Secure` flag. */
  secure?: boolean;
  /** `SameSite` attribute. */
  sameSite?: CookieSameSite;
}

/**
 * Serialize a cookie name/value pair plus attributes into a `Set-Cookie` value.
 * Matches the Express compatibility layer's serializer so cookies set via the
 * native response and via wrapped Express middleware are byte-identical.
 * @param name - Cookie name to serialize, percent-encoded on output.
 * @param value - Cookie value to serialize, percent-encoded on output.
 * @param options - Cookie attributes.
 * @returns The serialized `Set-Cookie` header value.
 * @example
 * ```ts
 * serializeSetCookie('sid', 'abc', { httpOnly: true }); // 'sid=abc; Path=/; HttpOnly'
 * ```
 */
function serializeSetCookie(
  name: string,
  value: string,
  options: CookieOptions = {},
): string {
  const sameSite =
    options.sameSite === true
      ? 'Strict'
      : options.sameSite &&
        options.sameSite.charAt(0).toUpperCase() + options.sameSite.slice(1);
  return [
    `${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
    options.maxAge === undefined
      ? ''
      : `; Max-Age=${Math.floor(options.maxAge / 1000)}`,
    options.domain ? `; Domain=${options.domain}` : '',
    `; Path=${options.path ?? '/'}`,
    options.expires ? `; Expires=${options.expires.toUTCString()}` : '',
    options.httpOnly ? '; HttpOnly' : '',
    options.secure ? '; Secure' : '',
    sameSite ? `; SameSite=${sameSite}` : '',
  ].join('');
}

/**
 * Wrap native `Headers` in a Proxy that ALSO answers Express-style bracket
 * access (`headers['x-github-event']`) by delegating unknown string keys to
 * `Headers.get`, returning the value lower-cased-key-insensitively. Real
 * `Headers` members (`get`, `has`, `forEach`, `Symbol.iterator`, ...) pass
 * through untouched, so the object remains a fully functional `Headers` for
 * Nest internals and the compat layers while letting unmodified controllers
 * that read `req.headers[name]` (the standard Express idiom) keep working.
 * @param headers - The native request headers.
 * @returns A `Headers`-compatible proxy supporting bracket access.
 * @example
 * ```ts
 * const headers = headerProxy(request.headers);
 * headers['x-github-event']; // the header value, or undefined
 * ```
 */
function headerProxy(headers: Headers): Headers {
  return new Proxy(headers, {
    get(target, property, receiver) {
      if (typeof property === 'string' && !(property in target)) {
        const value = target.get(property);
        return value ?? undefined;
      }
      // eslint-disable-next-line tslop/no-reflect-get -- looks up members on the Headers target by arbitrary property key through the proxy
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value === 'function') {
        const bound: unknown = value.bind(target);

        return bound;
      }

      return value;
    },
    has(target, property) {
      if (typeof property === 'string' && target.has(property)) {
        return true;
      }
      return Reflect.has(target, property);
    },
  });
}

/** The subset of Nest's `StreamableFile` the adapter reads. */
interface StreamableFileLike {
  /** Return the underlying Node Readable stream. */
  getStream(): NodeStreamLike;
  /** Return the response headers (type, disposition, length). */
  getHeaders(): {
    type?: string;
    disposition?: string;
    length?: number;
  };
}

/**
 * Detect Nest's `StreamableFile` structurally (no import to keep the adapter
 * decoupled from `@nestjs/common`'s runtime), so controllers that return a
 * StreamableFile stream their bytes instead of being JSON-serialized.
 * @param body - The value a controller returned.
 * @returns The value typed as a StreamableFile, or `null` if it is not one.
 * @example
 * ```ts
 * const file = asStreamableFile(controllerResult);
 * if (file) {
 *   adapter.reply(res, file);
 * }
 * ```
 */
function asStreamableFile(body: unknown): StreamableFileLike | null {
  return isStreamableFile(body) ? body : null;
}

/**
 * Tells whether a value has the `getStream` and `getHeaders` methods of a
 * Nest `StreamableFile`.
 * @param body - The value a controller returned.
 * @returns True when both methods are present.
 * @example
 * ```ts
 * isStreamableFile(new StreamableFile(buffer)); // true
 * ```
 */
function isStreamableFile(body: unknown): body is StreamableFileLike {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  return (
    'getStream' in body &&
    typeof body.getStream === 'function' &&
    'getHeaders' in body &&
    typeof body.getHeaders === 'function'
  );
}

/** Structural subset of a Node Readable stream that the adapter converts. */
type NodeStreamLike = {
  on(event: string, callback: (arg?: unknown) => void): void;
};

/** Byte stream that the Workers runtime can send as a response body. */

type WebByteStream = ReadableStream<Uint8Array>;

/**
 * Convert a Node Readable stream into a Web `ReadableStream` so the Workers
 * runtime can stream it as a response body. Uses the native `Readable.toWeb`
 * when present (Node/`nodejs_compat`), and otherwise pumps the Node stream's
 * `data`/`end`/`error` events into a Web stream manually.
 * @param nodeStream - The Node Readable stream to convert.
 * @returns A Web `ReadableStream` over the same bytes.
 * @example
 * ```ts
 * const web = nodeStreamToWeb(readable);
 * return new Response(web);
 * ```
 */
function nodeStreamToWeb(nodeStream: NodeStreamLike): WebByteStream {
  const ctor: unknown = nodeStream.constructor;
  if (typeof ctor === 'function' && 'toWeb' in ctor) {
    const toWeb: unknown = ctor.toWeb;
    if (typeof toWeb === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Readable.toWeb is a Node-only static reached by duck-typing, because the adapter must not import node:stream, and its result is a ReadableStream of bytes by Node's own contract
      return Reflect.apply(toWeb, ctor, [nodeStream]) as WebByteStream;
    }
  }
  const stream = nodeStream;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on('data', (chunk) => {
        if (chunk instanceof Uint8Array) {
          controller.enqueue(chunk);
        } else if (chunk instanceof ArrayBuffer) {
          controller.enqueue(new Uint8Array(chunk));
        } else {
          // Anything else is not bytes and contributes none.
        }
      });
      stream.on('end', () => controller.close());
      stream.on('error', (err) => controller.error(err));
    },
  });
}

/**
 * A buffered {@link CloudflareResponse} that also carries the internal
 * `settled` promise {@link CloudflareAdapter.handle} awaits for
 * deferred-settle handlers (e.g. `@Res()` controllers).
 */
type BufferedResponse = CloudflareResponse & {
  /** Resolves once a body has been produced. */
  readonly settled: Promise<void>;
};

/** A connect-style continuation callback; an error short-circuits the chain. */
type Next = (err?: unknown) => void;

/** A request handler in the adapter's internal `(req, res, next)` shape; error handlers also receive the error. */
type Handler = (
  req: CloudflareRequest,
  res: CloudflareResponse,
  next: Next,
  err?: unknown,
  // eslint-disable-next-line tslop/no-unknown-returns -- handlers and hooks return whatever the application returns, and the adapter ignores it
) => unknown;

/**
 * Tells whether a value Nest handed to the adapter can be called as a middleware.
 * Only callability can be checked at run time; the signature is Nest's contract.
 * @param value - The middleware or route handler Nest passed in.
 * @returns True when the value is a function.
 * @example
 * ```ts
 * isHandler((req, res, next) => next()); // true
 * ```
 */
function isHandler(value: unknown): value is Handler {
  return typeof value === 'function';
}

/**
 * Tells whether a value passed to `app.use()` can be called as Express middleware.
 * @param value - The argument of `use`.
 * @returns True when the value is a function.
 * @example
 * ```ts
 * isExpressMiddleware(helmet()); // true
 * ```
 */
function isExpressMiddleware(value: unknown): value is ExpressMiddleware {
  return typeof value === 'function';
}

/**
 * Tells whether the second argument of a Fastify route shorthand is the handler
 * rather than the route options.
 * @param value - The options object or handler given to `get`, `post` and the like.
 * @returns True when the value is the handler function.
 * @example
 * ```ts
 * isRouteHandler(async () => 'ok'); // true
 * ```
 */
function isRouteHandler(
  value: Partial<FastifyRouteOptions> | FastifyRouteHandler | undefined,
): value is FastifyRouteHandler {
  return typeof value === 'function';
}

/** Route parameters extracted from a matched path. */
type Params = Record<string, string | undefined>;

/** A parametric route: its compiled `URLPattern` and the handler to run. */
type DynamicRoute = {
  /** Compiled pattern matched against the request URL. */
  readonly pattern: URLPatternInstance;
  /** Handler invoked when the pattern matches. */
  readonly handler: Handler;
};

/** Per-method route storage: O(1) exact paths plus a list of parametric routes. */
type Bucket = {
  /** Static paths mapped to their (ordered) handler lists. */
  readonly exact: Map<string, Handler[]>;
  /** Parametric routes tried in registration order when no exact path matches. */
  readonly dynamic: DynamicRoute[];
};

/** The result of natively parsing a request body. */
type ParsedBody = {
  /** Parsed body value (object, string, or `undefined`). */
  readonly body?: unknown;
  /** Raw body bytes, retained when `{ rawBody: true }` semantics apply. */
  readonly rawBody?: Buffer;
  /** Uploaded files keyed by field name (multipart only). */
  readonly files: Record<string, File>;
};

/** A handler paired with the params extracted from the route that matched it. */
type HandlerEntry = {
  /** The matched route's handler. */
  readonly handler: Handler;
  /** Params bound by this specific route. */
  readonly params: Params;
};

/** The outcome of matching a request: the candidate handler chain and params. */
type Match = {
  /** Candidate handlers, each with its own bound params. */
  readonly handlers: HandlerEntry[];
  /** Params from the first matching route (exposed before dispatch). */
  readonly params: Params;
};

/**
 * Frozen sentinel used ONLY for internal reference-equality checks (e.g.
 * "did this route contribute params yet?"). It must never be handed out as a
 * live per-request value: ESM is strict mode, so middleware/handlers that write
 * to `req.query`/`req.params`/`req.files`/`req.cookies` would throw
 * `TypeError: object is not extensible`. Use {@link emptyRecord} to expose a
 * fresh, mutable `{}` instead.
 */
const EMPTY = Object.freeze({}) as Record<string, never>;

/**
 * Create a fresh, mutable empty record. Use for any field exposed to user code.
 * @template T - The type of the values held by the record.
 * @returns A new empty object.
 * @example
 * ```ts
 * const query = emptyRecord<string>(); // {}
 * ```
 */
function emptyRecord<T>(): Record<string, T> {
  return {};
}

/** HTTP verbs registered by {@link CloudflareAdapter.all}. */
const ALL_VERBS = [
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'OPTIONS',
  'HEAD',
] as const satisfies readonly string[];

/**
 * Whether a route path is parametric (and so must be matched via `URLPattern`)
 * rather than a static path eligible for O(1) exact lookup.
 * @param path - The route path to classify.
 * @returns `true` if the path contains a param, wildcard, or group.
 * @example
 * ```ts
 * isDynamic('/users/:id'); // true
 * isDynamic('/health'); // false
 * ```
 */
function isDynamic(path: string): boolean {
  return path.includes(':') || path.includes('*') || path.includes('(');
}

/**
 * Translate path-to-regexp v8 syntax (the grammar Nest 11 requires and emits)
 * into the Workers `URLPattern` grammar.
 *
 * Nest's `LegacyRouteConverter` produces catch-all routes like `{*path}` /
 * `*path` (bare `*` is rejected in path-to-regexp v8). URLPattern uses a
 * different grammar where a named wildcard is written `:path*`. Without this
 * translation every splat/catch-all route silently 404s because
 * `new URLPattern({pathname:'/{*path}'}).exec({pathname:'/a/b'})` is `null`.
 *
 * - `{*name}` and `*name` -> `:name*` (named wildcard, captured under `name`)
 * - `{ ... }` optional wrappers are unwrapped
 * - bare `*` / `(.*)` -> `*` (URLPattern wildcard, captured under `0`).
 * @param path - Route path in path-to-regexp v8 syntax.
 * @returns The equivalent URLPattern pathname.
 * @example
 * ```ts
 * normalizePathPattern('/{*path}'); // '/:path*'
 * ```
 */
function normalizePathPattern(path: string): string {
  return unwrapBraces(
    path
      // `{*name}` -> `:name*`
      .replaceAll(/\{\*(\w+)\}/gu, ':$1*')
      // `*name` -> `:name*`
      .replaceAll(/\*(\w+)/gu, ':$1*')
      // `(.*)` -> `*`
      .replaceAll('(.*)', '*'),
  );
}

/**
 * Strip every `{ ... }` wrapper, keeping its contents. Equivalent to
 * replacing `/{([^}]*)}/g` with `$1`, but scans once so an unclosed `{` cannot
 * cause repeated rescans.
 * @param path - Route path that may contain brace wrappers.
 * @returns The path with each closed brace pair removed.
 * @example
 * ```ts
 * unwrapBraces('/a/{b}'); // '/a/b'
 * ```
 */
function unwrapBraces(path: string): string {
  // eslint-disable-next-line functional/no-let -- scan state of the single pass over the path
  let result = '';
  // eslint-disable-next-line functional/no-let -- scan state of the single pass over the path
  let cursor = 0;
  // eslint-disable-next-line functional/no-loop-statements -- scans braces with an index so an unclosed brace cannot cause rescans
  for (;;) {
    const open = path.indexOf('{', cursor);
    const close = open === -1 ? -1 : path.indexOf('}', open + 1);
    if (close === -1) {
      return result + path.slice(cursor);
    }
    result += path.slice(cursor, open) + path.slice(open + 1, close);
    cursor = close + 1;
  }
}

/**
 * Build a query object from search params, preserving repeated keys as arrays.
 * `?a=1&a=2&b=3` becomes `{ a: ['1', '2'], b: '3' }`.
 * @param params - Search parameters parsed from the request URL.
 * @returns The query record, with repeated keys collected into arrays.
 * @example
 * ```ts
 * parseQuery(new URLSearchParams('a=1&a=2&b=3')); // { a: ['1', '2'], b: '3' }
 * ```
 */
function parseQuery(
  params: URLSearchParams,
): Record<string, string | string[]> {
  return Object.fromEntries(
    Array.from(new Set(params.keys()), (key) => {
      const values = params.getAll(key);
      return [key, values.length === 1 ? values[0] : values];
    }),
  );
}

/**
 * Parse a `Cookie` request header into a name/value record, URL-decoding values.
 * @param header - The raw `Cookie` header value, or `null` if absent.
 * @returns A record of cookie names to decoded values.
 * @example
 * ```ts
 * parseCookies('sid=abc; theme=dark'); // { sid: 'abc', theme: 'dark' }
 * ```
 */
function parseCookies(header: string | null): Record<string, string> {
  if (!header) {
    return emptyRecord<string>();
  }
  return Object.fromEntries(
    header
      .split(';')
      .map((part) => {
        const separatorIndex = part.indexOf('=');
        if (separatorIndex <= 0) {
          return null;
        }
        const name = part.slice(0, separatorIndex).trim();
        const value = decodeURIComponent(part.slice(separatorIndex + 1).trim());
        return [name, value] as const;
      })
      .filter((entry): entry is readonly [string, string] => entry !== null),
  );
}

/** Mount paths Nest emits for whole-app middleware; such middleware always runs. */
const WHOLE_APP_MOUNTS: ReadonlySet<string> = new Set([
  '*',
  '/',
  '/*',
  // Nest's whole-app wildcard forms (RouteInfoPathExtractor output).
  '/{*path}',
  '/(.*)',
  '*path',
  '/*path',
]);

/** A function that registers a handler for one path, such as the adapter's `get`. */
type RouteRegistrar = (path: string, handler: Handler) => void;

/**
 * Resolve the `allow` value of a CORS origin callback to the origin to send.
 * A string is used verbatim, and a truthy flag reflects the request origin.
 * @param allow - The `allow` value Nest's origin callback produced.
 * @param requestOrigin - The request's `Origin` header value.
 * @returns The origin to send, or `''` when the origin is denied.
 * @example
 * ```ts
 * originFromAllow(true, 'https://app.example.com'); // 'https://app.example.com'
 * originFromAllow('https://api.example.com', 'https://app.example.com'); // 'https://api.example.com'
 * ```
 */
function originFromAllow(
  allow: boolean | string | undefined,
  requestOrigin: string,
): string {
  if (typeof allow === 'string') {
    return allow;
  }
  return allow ? requestOrigin : '';
}

/**
 * Whether a status code forbids a response body (1xx, 204, 205 and 304).
 * @param statusCode - The HTTP status code to check.
 * @returns `true` when the response must not carry a body.
 * @example
 * ```ts
 * isNullBodyStatus(204); // true
 * isNullBodyStatus(200); // false
 * ```
 */
function isNullBodyStatus(statusCode: number): boolean {
  return statusCode < 200 || [204, 205, 304].includes(statusCode);
}

/**
 * Whether a value passed to `send` should be JSON-encoded rather than sent as-is.
 * Native body types such as blobs, streams, form data and byte buffers are sent unchanged.
 * @param body - The value passed to `send`.
 * @returns `true` when the value should be JSON-encoded.
 * @example
 * ```ts
 * isJsonBody({ ok: true }); // true
 * isJsonBody(new Uint8Array([1, 2])); // false
 * ```
 */
function isJsonBody(body: unknown): boolean {
  return (
    typeof body === 'object' && !isFormLikeBody(body) && !isBufferLikeBody(body)
  );
}

/**
 * Whether a value is a form or file body that the runtime sends as-is.
 * @param body - The value to check.
 * @returns `true` for blobs, form data and URL-encoded search parameters.
 * @example
 * ```ts
 * isFormLikeBody(new FormData()); // true
 * ```
 */
function isFormLikeBody(body: unknown): boolean {
  return (
    body instanceof Blob ||
    body instanceof FormData ||
    body instanceof URLSearchParams
  );
}

/**
 * Whether a value is a byte buffer or stream that the runtime sends as-is.
 * @param body - The value to check.
 * @returns `true` for array buffers, byte arrays and streams.
 * @example
 * ```ts
 * isBufferLikeBody(new Uint8Array([1])); // true
 * ```
 */
function isBufferLikeBody(body: unknown): boolean {
  return (
    body instanceof ArrayBuffer ||
    body instanceof Uint8Array ||
    body instanceof ReadableStream
  );
}

/**
 * Parse a multipart form body into plain fields and uploaded files.
 * A malformed or truncated body is treated as empty instead of failing the request.
 * @param request - The native Web `Request` carrying the multipart body.
 * @returns The parsed fields as `body`, and the uploaded files keyed by field name.
 * @example
 * ```ts
 * const { body, files } = await parseMultipartBody(request);
 * const avatar = files['avatar'];
 * ```
 */
async function parseMultipartBody(request: Request): Promise<ParsedBody> {
  // `request.formData()` rejects on a malformed/truncated body or a missing
  // boundary. This runs OUTSIDE handle()'s try/catch, so a throw here would
  // escape as an unhandled rejection and bypass the controlled error path.
  // Treat an unparseable multipart body as empty rather than crashing.
  try {
    const form = await request.formData();
    const entries = [...form];
    return {
      body: Object.fromEntries(
        entries.filter(([, value]) => !(value instanceof File)),
      ),
      files: Object.fromEntries(
        entries.filter(
          (entry): entry is [string, File] => entry[1] instanceof File,
        ),
      ),
    };
  } catch {
    return { body: {}, files: emptyRecord<File>() };
  }
}

/**
 * Normalize an optional hook, or a list of hooks, into an array.
 * @template T - The hook type held in the list.
 * @param hooks - A single hook, an array of hooks, or `undefined`.
 * @returns The hooks as an array; empty when none are given.
 * @example
 * ```ts
 * toHookList(undefined); // []
 * toHookList(onRequestHook); // [onRequestHook]
 * ```
 */
function toHookList<T>(hooks: T | T[] | undefined): T[] {
  if (!hooks) {
    return [];
  }
  return Array.isArray(hooks) ? hooks : [hooks];
}

/**
 * Run one Fastify hook against a request and reply, awaiting either its returned promise or its `done` callback.
 * @param hook - The hook to run; hooks taking a third argument are callback-style.
 * @param request - The Fastify-shaped request handed to the hook.
 * @param reply - The Fastify-shaped reply handed to the hook.
 * @returns A promise that resolves when the hook completes.
 * @throws When the hook throws or reports an error through `done`.
 * @example
 * ```ts
 * await runFastifyHook(async (request, reply) => {
 *   reply.header('x-request-id', '1');
 * }, request, reply);
 * ```
 */
async function runFastifyHook(
  hook: FastifyHook,
  request: FastifyCompatRequest,
  reply: FastifyCompatReply,
): Promise<void> {
  if (isAsyncHook(hook)) {
    return hook(request, reply);
  }
  return new Promise<void>((resolve, reject) => {
    hook(request, reply, (failure?: Error) =>
      failure ? reject(failure) : resolve(),
    );
  });
}

/**
 * Build the handler for one Fastify route. It applies the request and reply decorators, runs the route hooks in order, then calls the route handler.
 * @param opts - The Fastify route options, including hooks and the handler.
 * @param requestDecorators - Values decorated onto each request.
 * @param replyDecorators - Values decorated onto each reply.
 * @returns An adapter handler that serves the route.
 * @example
 * ```ts
 * const handler = buildRouteHandler(
 *   { method: 'GET', url: '/ping', handler: () => 'pong' },
 *   {},
 *   {},
 * );
 * adapter.get('/ping', handler);
 * ```
 */
function buildRouteHandler(
  opts: FastifyRouteOptions,
  requestDecorators: Record<string, unknown>,
  replyDecorators: Record<string, unknown>,
): Handler {
  return async (req, res) => {
    const fastifyReq = createFastifyRequest(req);
    const fastifyReply = createFastifyReply(res);

    // eslint-disable-next-line functional/no-loop-statements -- copies the decorator values onto the request or reply one by one
    for (const [key, value] of Object.entries(requestDecorators)) {
      // eslint-disable-next-line functional/immutable-data -- decorator values are attached to the Fastify request or reply object, as Fastify does
      fastifyReq[key] =
        typeof value === 'function'
          ? Reflect.apply(value, undefined, [])
          : value;
    }
    // eslint-disable-next-line functional/no-loop-statements -- copies the decorator values onto the request or reply one by one
    for (const [key, value] of Object.entries(replyDecorators)) {
      // eslint-disable-next-line functional/immutable-data -- decorator values are attached to the Fastify request or reply object, as Fastify does
      fastifyReply[key] =
        typeof value === 'function'
          ? Reflect.apply(value, undefined, [])
          : value;
    }

    const hooks = [
      ...toHookList(opts.onRequest),
      ...toHookList(opts.preValidation),
      ...toHookList(opts.preHandler),
    ];

    // eslint-disable-next-line functional/no-loop-statements -- hooks run one after another and stop once the reply is sent
    for (const hook of hooks) {
      if (fastifyReply.sent) {
        break;
      }
      await runFastifyHook(hook, fastifyReq, fastifyReply);
    }

    const result = fastifyReply.sent
      ? undefined
      : await opts.handler(fastifyReq, fastifyReply);
    if (result !== undefined && !fastifyReply.sent) {
      fastifyReply.send(result);
    }
  };
}

/**
 * CloudflareAdapter — a Cloudflare-native Nest HTTP adapter.
 *
 * No Express, no node:http, no port — it routes a Web `Request` straight into
 * Nest's pipeline and returns a Web `Response`. Routing is O(1) for static
 * paths and falls back to `URLPattern` only for parametric routes. Application
 * code stays 100% Nest; everything Cloudflare-shaped is handled here.
 *
 * Because Workers invoke the adapter through a `fetch` export rather than by
 * binding a port, {@link CloudflareAdapter.listen} does not start a server —
 * wire the public {@link CloudflareAdapter.handle} entry point into your
 * Worker's `fetch` export instead:.
 *
 * ```ts
 * const app = await NestFactory.create(AppModule, new CloudflareAdapter());
 * await app.init();
 * export default { fetch: (req: Request) => adapter.handle(req) };
 * ```
 *
 * The adapter also mirrors the Express/Fastify compatibility surface of the
 * reference Deno adapter via {@link CloudflareAdapter.useExpressMiddleware},
 * {@link CloudflareAdapter.getExpressApp}, {@link CloudflareAdapter.useFastifyHook}
 * and friends.
 */
export class CloudflareAdapter extends AbstractHttpAdapter<
  CloudflareHttpServer | undefined,
  CloudflareRequest,
  CloudflareResponse
> {
  /** Registered routes, indexed by HTTP method. */
  private readonly buckets = new Map<string, Bucket>();

  /** Registered middleware, each with the path pattern that gates it. */
  private readonly middleware: {
    /** Pattern the request path must match, or `null` to always run. */
    readonly match: URLPatternInstance | null;
    /** The middleware function. */
    readonly fn: Handler;
  }[] = [];

  /** Active CORS configuration, or `null` when CORS is disabled. */
  private cors: CloudflareCorsOptions | null = null;

  /** The lightweight server handle exposed to Nest's lifecycle. */
  private server: CloudflareHttpServer | undefined;

  /** Nest's exception-filter entry point, if registered. */
  private errorHandler:
    | ((error: Error, req: CloudflareRequest, res: CloudflareResponse) => void)
    | undefined;

  /** Custom 404 handler, if registered. */
  private notFoundHandler:
    ((req: CloudflareRequest, res: CloudflareResponse) => void) | undefined;

  /**
   * Create an adapter; the optional instance is accepted only for Nest parity.
   * @param instance - Accepted for parity; there is no underlying framework
   * instance on Workers, so a placeholder object is passed to the base class.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * ```
   */
  constructor(instance?: unknown) {
    super(instance ?? {});
  }

  /**
   * Create a new adapter instance.
   * @returns A fresh {@link CloudflareAdapter}.
   * @example
   * ```ts
   * const adapter = CloudflareAdapter.create();
   * ```
   */
  public static create(): CloudflareAdapter {
    return new CloudflareAdapter();
  }

  /**
   * Register a `GET` route. Nest calls this during init as `(path, handler)`.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.get('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public get(...args: readonly unknown[]): void {
    this.register('GET', args);
  }

  /**
   * Register a `POST` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.post('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public post(...args: readonly unknown[]): void {
    this.register('POST', args);
  }

  /**
   * Register a `PUT` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.put('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public put(...args: readonly unknown[]): void {
    this.register('PUT', args);
  }

  /**
   * Register a `DELETE` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.delete('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public delete(...args: readonly unknown[]): void {
    this.register('DELETE', args);
  }

  /**
   * Register a `PATCH` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.patch('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public patch(...args: readonly unknown[]): void {
    this.register('PATCH', args);
  }

  /**
   * Register an `OPTIONS` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.options('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public options(...args: readonly unknown[]): void {
    this.register('OPTIONS', args);
  }

  /**
   * Register a `HEAD` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.head('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public head(...args: readonly unknown[]): void {
    this.register('HEAD', args);
  }

  /**
   * Register a `SEARCH` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.search('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public search(...args: readonly unknown[]): void {
    this.register('SEARCH', args);
  }

  /**
   * Register a WebDAV `PROPFIND` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.propfind('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public propfind(...args: readonly unknown[]): void {
    this.register('PROPFIND', args);
  }

  /**
   * Register a WebDAV `PROPPATCH` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.proppatch('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public proppatch(...args: readonly unknown[]): void {
    this.register('PROPPATCH', args);
  }

  /**
   * Register a WebDAV `MKCOL` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.mkcol('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public mkcol(...args: readonly unknown[]): void {
    this.register('MKCOL', args);
  }

  /**
   * Register a WebDAV `COPY` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.copy('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public copy(...args: readonly unknown[]): void {
    this.register('COPY', args);
  }

  /**
   * Register a WebDAV `MOVE` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.move('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public move(...args: readonly unknown[]): void {
    this.register('MOVE', args);
  }

  /**
   * Register a WebDAV `LOCK` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.lock('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public lock(...args: readonly unknown[]): void {
    this.register('LOCK', args);
  }

  /**
   * Register a WebDAV `UNLOCK` route.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.unlock('/health', (req, res) => adapter.end(res, 'ok'));
   * ```
   */
  public unlock(...args: readonly unknown[]): void {
    this.register('UNLOCK', args);
  }

  /**
   * Register the same handler under every supported HTTP verb.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.all('/ping', (req, res) => adapter.end(res, 'pong'));
   * ```
   */
  public all(...args: readonly unknown[]): void {
    // eslint-disable-next-line functional/no-loop-statements -- registers the route once per HTTP verb
    for (const verb of ALL_VERBS) {
      this.register(verb, args);
    }
  }

  /**
   * Mount global or path-scoped middleware (backs Nest's `app.use()`).
   * @param args - Either `(middleware)` or `(path, middleware)`; non-function
   * middleware are ignored.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * adapter.use('/api', (req, res, next) => next());
   * ```
   */
  public use(...args: readonly unknown[]): void {
    const hasPath = args.length >= 2;
    const fn: unknown = hasPath ? args[1] : args[0];
    if (!isHandler(fn)) {
      return;
    }
    const pathArgument: unknown = args[0];
    const path =
      hasPath && typeof pathArgument === 'string' ? pathArgument : null;
    // eslint-disable-next-line functional/immutable-data -- middleware is appended in registration order
    this.middleware.push({
      match: CloudflareAdapter.middlewarePattern(path),
      fn,
    });
  }

  /**
   * The adapter's entry point: route a native Web `Request` through CORS,
   * middleware, the matched handler chain and any error/not-found handlers,
   * then serialize the buffered result into a native Web `Response`. Wire this
   * into a Worker's `fetch` export.
   * @param request - The incoming Web `Request`.
   * @returns The Web `Response` to return from the Worker.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * export default { fetch: (request: Request) => adapter.handle(request) };
   * ```
   */
  public async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (
      this.cors &&
      request.method === 'OPTIONS' &&
      request.headers.get('access-control-request-method') !== null
    ) {
      return this.preflight(request);
    }

    const match = this.matchRoute(request.method, url);
    if (!match && this.middleware.length === 0 && !this.cors) {
      return this.notFound(request, url);
    }

    const req = await this.buildRequest(request, url, match?.params ?? EMPTY);
    const res = CloudflareAdapter.buildResponse();

    try {
      if (this.middleware.length > 0) {
        await this.runMiddleware(req, res, url);
        if (res.sent) {
          this.applyCors(req, res);
          return CloudflareAdapter.toResponse(res, request.method);
        }
      }
      this.applyCors(req, res);

      if (!match) {
        return this.notFound(request, url, res);
      }

      const handled = await this.dispatchHandlers(req, res, match.handlers);
      if (!handled) {
        return this.notFound(request, url, res);
      }
      // NOTE: the adapter buffers the response and awaits it settling, so
      // handlers that never settle (e.g. @Sse() streams or @Res() handlers that
      // never call send/end) are not supported — see README "Known Issues".
      if (!res.sent) {
        await res.settled;
      }
    } catch (error) {
      if (this.errorHandler) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the public setErrorHandler type promises an Error, and the thrown value is passed through unchanged so a handler sees exactly what was thrown
        this.errorHandler(error as Error, req, res);
        // An async exception filter (e.g. one that awaits a logger before
        // replying) writes the response on a later tick. Await settling so the
        // intended error body is produced before we serialize `res`, mirroring
        // the success path at lines above.
        if (!res.sent) {
          await res.settled;
        }
      } else if (res.sent) {
        // Without an error handler, a response that is already sent is kept.
      } else {
        // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
        res.statusCode = 500;
        // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
        res.body = 'Internal Server Error';
      }
    }
    return CloudflareAdapter.toResponse(res, request.method);
  }

  /**
   * Use Express middleware with the Cloudflare adapter.
   *
   * Wraps Express middleware so it runs against the adapter's request/response
   * objects, letting you reuse existing Express middleware packages such as
   * `helmet()` or `cookie-parser`.
   * @example
   * ```ts
   * import helmet from 'helmet';
   * const adapter = new CloudflareAdapter();
   * adapter.useExpressMiddleware(helmet());
   * adapter.useExpressMiddleware('/api', compression());
   * ```
   */
  public useExpressMiddleware(
    middleware: ExpressMiddleware | ExpressErrorMiddleware,
  ): void;
  public useExpressMiddleware(
    path: string,
    middleware: ExpressMiddleware | ExpressErrorMiddleware,
  ): void;
  public useExpressMiddleware(
    pathOrMiddleware: string | ExpressMiddleware | ExpressErrorMiddleware,
    middleware?: ExpressMiddleware | ExpressErrorMiddleware,
  ): void {
    if (typeof pathOrMiddleware === 'function') {
      this.use(wrapExpressMiddleware(pathOrMiddleware));
    } else if (middleware) {
      this.use(pathOrMiddleware, wrapExpressMiddleware(middleware));
    } else {
      // Without a middleware argument there is nothing to register.
    }
  }

  /**
   * Create an Express-like app instance for middleware that expects `app.use()`.
   *
   * Some Express middleware require an Express app instance; this returns a
   * compatible shim that routes registrations through the adapter.
   * @returns An Express-like app whose routes and middleware are registered on this adapter.
   * @example
   * ```ts
   * const adapter = new CloudflareAdapter();
   * const expressApp = adapter.getExpressApp();
   * expressApp.use(session({ secret: 'keyboard cat' }));
   * ```
   */
  public getExpressApp(): ExpressLikeApp {
    const settings: Record<string, unknown> = {};

    const registerRoute = (
      method: RouteRegistrar,
      path: string,
      handlers: ExpressMiddleware[],
    ): void => {
      // eslint-disable-next-line functional/no-loop-statements -- registers each handler in order
      for (const handler of handlers) {
        method.call(this, path, async (req, res) => {
          await handler(
            createExpressRequest(req),
            createExpressResponse(res),
            () => {},
          );
        });
      }
    };

    const app: ExpressLikeApp = {
      locals: {},
      settings,

      use: (...args: unknown[]): void => {
        if (args.length === 1 && isExpressMiddleware(args[0])) {
          this.useExpressMiddleware(args[0]);
        } else if (
          args.length === 2 &&
          typeof args[0] === 'string' &&
          isExpressMiddleware(args[1])
        ) {
          this.useExpressMiddleware(args[0], args[1]);
        } else if (args.length >= 2) {
          const path = typeof args[0] === 'string' ? args[0] : '*';
          const handlers = typeof args[0] === 'string' ? args.slice(1) : args;
          // eslint-disable-next-line functional/no-loop-statements -- registers each handler in order
          for (const handler of handlers) {
            if (isExpressMiddleware(handler)) {
              this.useExpressMiddleware(path, handler);
            }
          }
        } else {
          // Calls without a usable middleware argument are ignored.
        }
      },

      get: (path, ...handlers) =>
        registerRoute(this.get.bind(this), path, handlers),
      post: (path, ...handlers) =>
        registerRoute(this.post.bind(this), path, handlers),
      put: (path, ...handlers) =>
        registerRoute(this.put.bind(this), path, handlers),
      delete: (path, ...handlers) =>
        registerRoute(this.delete.bind(this), path, handlers),
      patch: (path, ...handlers) =>
        registerRoute(this.patch.bind(this), path, handlers),
      options: (path, ...handlers) =>
        registerRoute(this.options.bind(this), path, handlers),
      head: (path, ...handlers) =>
        registerRoute(this.head.bind(this), path, handlers),
      all: (path, ...handlers) =>
        registerRoute(this.all.bind(this), path, handlers),

      set(key, value) {
        // eslint-disable-next-line functional/immutable-data -- app.set, enable and disable write into the settings table that app.get reads
        settings[key] = value;
      },
      enable(key) {
        // eslint-disable-next-line functional/immutable-data -- app.set, enable and disable write into the settings table that app.get reads
        settings[key] = true;
      },
      disable(key) {
        // eslint-disable-next-line functional/immutable-data -- app.set, enable and disable write into the settings table that app.get reads
        settings[key] = false;
      },
      enabled(key) {
        return Boolean(settings[key]);
      },
      disabled(key) {
        return !settings[key];
      },
    };

    return app;
  }

  /**
   * Register a Fastify plugin with the Cloudflare adapter.
   * @param plugin - Fastify plugin to register on the adapter.
   * @param opts - Options passed to the plugin.
   * @example
   * ```ts
   * await adapter.registerFastifyPlugin(myPlugin, { option: true });
   * ```
   */
  public async registerFastifyPlugin<Options = Record<string, unknown>>(
    plugin: FastifyPlugin<Options> | FastifyPluginAsync<Options>,
    opts?: Options,
  ): Promise<void> {
    const instance = this.getFastifyInstance();
    await wrapFastifyPlugin(plugin, instance, opts);
  }

  /**
   * Use a Fastify hook with the Cloudflare adapter.
   *
   * Wraps a Fastify-style hook so it runs in the adapter's middleware chain.
   * @param _name - Hook name, accepted for parity since all hooks run in the chain.
   * @param hook - Fastify-style hook to wrap as middleware.
   * @example
   * ```ts
   * adapter.useFastifyHook('onRequest', async (request, reply) => {
   *   console.log('Request received:', request.url);
   * });
   * ```
   */
  public useFastifyHook(_name: FastifyHookName, hook: FastifyHook): void {
    // The hook name is accepted for parity; all hooks run in the chain.
    this.use(wrapFastifyHook(hook));
  }

  /**
   * Get a Fastify-like instance for plugins/hooks that require it.
   * @returns A Fastify-like instance whose hooks, decorators and routes use this adapter.
   * @example
   * ```ts
   * const fastify = adapter.getFastifyInstance();
   * fastify.addHook('onRequest', async (request, reply) => { ... });
   * ```
   */
  public getFastifyInstance(): FastifyLikeInstance {
    const decorators: Record<string, unknown> = {};
    const requestDecorators: Record<string, unknown> = {};
    const replyDecorators: Record<string, unknown> = {};

    const registerHook = (name: FastifyHookName, hook: FastifyHook): void => {
      this.useFastifyHook(name, hook);
    };
    const allRoute: RouteRegistrar = (path, handler) => this.all(path, handler);

    const routeRegistrars = new Map<string, RouteRegistrar>([
      ['GET', (path, handler) => this.get(path, handler)],
      ['POST', (path, handler) => this.post(path, handler)],
      ['PUT', (path, handler) => this.put(path, handler)],
      ['DELETE', (path, handler) => this.delete(path, handler)],
      ['PATCH', (path, handler) => this.patch(path, handler)],
      ['OPTIONS', (path, handler) => this.options(path, handler)],
      ['HEAD', (path, handler) => this.head(path, handler)],
    ]);

    const instance: FastifyLikeInstance = {
      log: createFastifyLogger(),
      prefix: '',

      decorate(name, value) {
        // eslint-disable-next-line functional/immutable-data -- decorate() registers the value on the table copied onto each request or reply
        decorators[name] = value;
        return instance;
      },
      decorateRequest(name, value) {
        // eslint-disable-next-line functional/immutable-data -- decorate() registers the value on the table copied onto each request or reply
        requestDecorators[name] = value;
        return instance;
      },
      decorateReply(name, value) {
        // eslint-disable-next-line functional/immutable-data -- decorate() registers the value on the table copied onto each request or reply
        replyDecorators[name] = value;
        return instance;
      },
      hasDecorator(name) {
        return name in decorators;
      },
      hasRequestDecorator(name) {
        return name in requestDecorators;
      },
      hasReplyDecorator(name) {
        return name in replyDecorators;
      },

      addHook(
        name: FastifyHookName,
        hook: FastifyHook | FastifyErrorHook | FastifyOnSendHook,
      ) {
        if (
          ['onRequest', 'preParsing', 'preValidation', 'preHandler'].includes(
            name,
          )
        ) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the hook name decides the hook's kind, and the check above leaves only the four request-phase names, whose hooks are FastifyHook, but TypeScript cannot correlate a name with its hook type
          registerHook(name, hook as FastifyHook);
        }
        return instance;
      },

      register<Options = Record<string, unknown>>(
        plugin: FastifyPlugin<Options> | FastifyPluginAsync<Options>,
        opts?: Options,
      ) {
        const logFailure = (reason: unknown): void => {
          instance.log.error(String(reason));
        };
        wrapFastifyPlugin(plugin, instance, opts).catch(logFailure);
        return instance;
      },

      route(opts: FastifyRouteOptions) {
        const methods = Array.isArray(opts.method)
          ? opts.method
          : [opts.method];

        // eslint-disable-next-line functional/no-loop-statements -- registers the route once per method
        for (const method of methods) {
          const register =
            routeRegistrars.get(method.toUpperCase()) ?? allRoute;
          register(
            opts.url,
            buildRouteHandler(opts, requestDecorators, replyDecorators),
          );
        }

        return instance;
      },

      get(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: 'GET',
          url: path,
          handler: h,
        });
      },
      post(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: 'POST',
          url: path,
          handler: h,
        });
      },
      put(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: 'PUT',
          url: path,
          handler: h,
        });
      },
      delete(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: 'DELETE',
          url: path,
          handler: h,
        });
      },
      patch(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: 'PATCH',
          url: path,
          handler: h,
        });
      },
      options(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: 'OPTIONS',
          url: path,
          handler: h,
        });
      },
      head(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: 'HEAD',
          url: path,
          handler: h,
        });
      },
      all(
        path: string,
        optsOrHandler?: Partial<FastifyRouteOptions> | FastifyRouteHandler,
        handler?: FastifyRouteHandler,
      ) {
        const h = isRouteHandler(optsOrHandler) ? optsOrHandler : handler!;
        const opts = typeof optsOrHandler === 'object' ? optsOrHandler : {};
        return instance.route({
          ...opts,
          method: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'],
          url: path,
          handler: h,
        });
      },
    };

    return instance;
  }

  /**
   * Write a body onto the response (Nest's primary reply path), inferring the
   * `Content-Type` from the body's kind, then settle the response.
   * @param res - The adapter response.
   * @param body - The body to send.
   * @param statusCode - Optional status code to set.
   * @example
   * ```ts
   * adapter.reply(res, { ok: true }, 201);
   * ```
   */
  public reply(
    res: CloudflareResponse,
    body: unknown,
    statusCode?: number,
  ): void {
    if (statusCode) {
      // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
      res.statusCode = statusCode;
    }
    const streamable = asStreamableFile(body);
    if (streamable) {
      // Nest's StreamableFile (returned from controllers as a streamed file
      // response, e.g. images). It carries its own Content-Type/Disposition via
      // getHeaders() and a Node Readable via getStream(); convert the Readable to
      // a Web ReadableStream so the Workers runtime can stream it.
      const fileHeaders = streamable.getHeaders();
      if (fileHeaders.type && !res.headers.has('content-type')) {
        res.headers.set('content-type', fileHeaders.type);
      }
      if (fileHeaders.disposition) {
        res.headers.set('content-disposition', fileHeaders.disposition);
      }
      if (fileHeaders.length !== undefined) {
        res.headers.set('content-length', String(fileHeaders.length));
      }
      const nodeStream = streamable.getStream();

      // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
      res.body = nodeStreamToWeb(nodeStream) as BodyInit;
      // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
      res.sent = true;
      // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
      res.headersSent = true;
      res.settle();
      return;
    }
    if (body === undefined || body === null) {
      // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
      res.body = null;
    } else if (typeof body === 'string') {
      // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
      res.body = body;
      if (!res.headers.has('content-type')) {
        res.headers.set('content-type', 'text/plain; charset=utf-8');
      }
    } else if (
      body instanceof Uint8Array ||
      body instanceof ArrayBuffer ||
      body instanceof ReadableStream
    ) {
      // eslint-disable-next-line functional/immutable-data, @typescript-eslint/no-unsafe-type-assertion -- the buffered response is read back when the Web Response is built, and the narrowed byte buffers or stream are valid bodies (TypeScript only objects because a Uint8Array may in theory sit on a SharedArrayBuffer, which Workers do not have)
      res.body = body as BodyInit;
    } else {
      // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
      res.body = JSON.stringify(body);
      if (!res.headers.has('content-type')) {
        res.headers.set('content-type', 'application/json; charset=utf-8');
      }
    }
    // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
    res.sent = true;
    // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
    res.headersSent = true;
    res.settle();
  }

  /**
   * Set the response status code.
   * @param res - The adapter response.
   * @param statusCode - HTTP status code.
   * @returns The same response, for chaining.
   * @example
   * ```ts
   * adapter.status(res, 201);
   * ```
   */
  public status(
    res: CloudflareResponse,
    statusCode: number,
  ): CloudflareResponse {
    // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
    res.statusCode = statusCode;
    return res;
  }

  /**
   * Buffer a redirect response and settle it.
   * @param res - The adapter response.
   * @param statusCode - Redirect status code (defaults to 302 when falsy).
   * @param url - Target location.
   * @example
   * ```ts
   * adapter.redirect(res, 301, '/new-location');
   * ```
   */
  public redirect(
    res: CloudflareResponse,
    statusCode: number,
    url: string,
  ): void {
    // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
    res.statusCode = statusCode || 302;
    res.headers.set('location', url);
    // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
    res.sent = true;
    // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
    res.headersSent = true;
    res.settle();
  }

  /**
   * End the response, optionally with a final message.
   * @param res - The adapter response.
   * @param message - Optional final body.
   * @example
   * ```ts
   * adapter.end(res, 'done');
   * ```
   */
  public end(res: CloudflareResponse, message?: string): void {
    res.end(message);
  }

  /**
   * Set a response header, replacing any existing value.
   * @param res - The adapter response.
   * @param name - Name of the response header to set.
   * @param value - Value to store under the header name.
   * @example
   * ```ts
   * adapter.setHeader(res, 'x-powered-by', 'workers');
   * ```
   */
  public setHeader(res: CloudflareResponse, name: string, value: string): void {
    res.headers.set(name, value);
  }

  /**
   * Read a response header value.
   * @param res - The adapter response.
   * @param name - Name of the response header to read.
   * @returns The header value, or `null` if absent.
   * @example
   * ```ts
   * const type = adapter.getHeader(res, 'content-type');
   * ```
   */
  public getHeader(res: CloudflareResponse, name: string): string | null {
    return res.headers.get(name);
  }

  /**
   * Append a value to a response header without replacing existing values.
   * @param res - The adapter response.
   * @param name - Name of the response header to extend.
   * @param value - Header value to append.
   * @example
   * ```ts
   * adapter.appendHeader(res, 'vary', 'Origin');
   * ```
   */
  public appendHeader(
    res: CloudflareResponse,
    name: string,
    value: string,
  ): void {
    res.headers.append(name, value);
  }

  /**
   * Whether the response has already been sent.
   * @param res - The adapter response.
   * @returns `true` once a body has been produced.
   * @example
   * ```ts
   * if (!adapter.isHeadersSent(res)) {
   *   adapter.end(res, 'late');
   * }
   * ```
   */
  public isHeadersSent(res: CloudflareResponse): boolean {
    return res.sent;
  }

  /**
   * Read the request's HTTP method.
   * @param req - Adapter request whose method is read.
   * @returns The HTTP method.
   * @example
   * ```ts
   * const method = adapter.getRequestMethod(req); // 'GET'
   * ```
   */
  public getRequestMethod(req: CloudflareRequest): string {
    return req.method;
  }

  /**
   * Read the request URL (path plus query string).
   * @param req - Adapter request whose URL is read.
   * @returns The path and query string of the request.
   * @example
   * ```ts
   * const url = adapter.getRequestUrl(req); // '/cats?page=2'
   * ```
   */
  public getRequestUrl(req: CloudflareRequest): string {
    return req.url;
  }

  /**
   * Read the request host name, falling back to the `Host` header.
   * @param req - Adapter request whose host name is read.
   * @returns The host name, or an empty string if unknown.
   * @example
   * ```ts
   * const host = adapter.getRequestHostname(req); // 'api.example.com'
   * ```
   */
  public getRequestHostname(req: CloudflareRequest): string {
    return req.hostname ?? req.headers.get('host') ?? '';
  }

  /**
   * Initialise the lightweight server handle Nest holds for its lifecycle.
   * There is no socket on Workers; the handle simply delegates to
   * {@link handle}.
   * @example
   * ```ts
   * adapter.initHttpServer();
   * ```
   */
  public initHttpServer(): void {
    this.server = {
      handle: async (request) => this.handle(request),
      finished: Promise.resolve(),
    };
    this.httpServer = this.server;
  }

  /**
   * On Cloudflare Workers there is no port to bind. {@link listen} Therefore
   * does NOT start a server — the Worker runtime invokes the adapter through a
   * `fetch` export instead. It simply records that it was called and fires the
   * optional callback so Nest's bootstrap completes.
   * @param _port - Ignored; Workers have no port to bind.
   * @param args - Optional callback invoked once Nest finishes starting.
   * @returns The underlying server handle.
   * @example
   * ```ts
   * adapter.listen(3000, () => console.log('ready'));
   * ```
   */
  // eslint-disable-next-line tslop/no-unknown-returns -- mirrors Nest's AbstractHttpAdapter.listen signature
  public listen(_port: unknown, ...args: readonly unknown[]): unknown {
    const onListen: unknown = args.find((arg) => typeof arg === 'function');
    if (typeof onListen === 'function') {
      Reflect.apply(onListen, undefined, []);
    }
    return this.httpServer;
  }

  /**
   * Get the server handle.
   * @returns The server handle, or `undefined` before init.
   * @example
   * ```ts
   * const server = adapter.getHttpServer();
   * ```
   */
  public getHttpServer(): CloudflareHttpServer | undefined {
    return this.server;
  }

  /**
   * Replace the server handle.
   * @param server - The handle to use.
   * @example
   * ```ts
   * adapter.setHttpServer({
   *   handle: (request) => adapter.handle(request),
   *   finished: Promise.resolve(),
   * });
   * ```
   */
  public setHttpServer(server: CloudflareHttpServer): void {
    this.server = server;
    this.httpServer = server;
  }

  /**
   * Tear down the adapter. A no-op on Workers, as there is nothing to close.
   * @returns An already-resolved promise.
   * @example
   * ```ts
   * await adapter.close();
   * ```
   */
  public async close(): Promise<void> {}

  /**
   * No-op: request bodies are parsed natively in {@link handle}, so there is no
   * separate body-parser middleware to register.
   * @example
   * ```ts
   * adapter.registerParserMiddleware(); // no-op on Workers
   * ```
   */
  public registerParserMiddleware(): void {
    // body is parsed natively in handle()
  }

  /**
   * Provide the factory Nest uses to register route-scoped middleware. The
   * returned `(path, callback)` registrar records each middleware against a
   * path matcher; the chain runs in {@link handle} before routing.
   * @param _method - The HTTP method the middleware is scoped to (unused — the
   * adapter matches middleware purely on path).
   * @returns A registrar that adds a middleware for the given path.
   * @example
   * ```ts
   * const register = adapter.createMiddlewareFactory(RequestMethod.ALL);
   * register('/api', (req, res, next) => next());
   * ```
   */
  public createMiddlewareFactory(
    _method: RequestMethod,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- Nest passes an untyped Function callback
  ): (path: string, fn: Function) => void {
    return (path, fn) => {
      if (!isHandler(fn)) {
        return;
      }
      // eslint-disable-next-line functional/immutable-data -- middleware is appended in registration order
      this.middleware.push({
        match: CloudflareAdapter.middlewarePattern(path),
        fn,
      });
    };
  }

  /**
   * Enable CORS handling for the application. Preflight `OPTIONS` requests are
   * answered automatically and the configured headers are applied to matching
   * responses.
   * @param options - CORS configuration; a permissive default is used when
   * omitted.
   * @example
   * ```ts
   * adapter.enableCors({ origin: ['https://app.example.com'], credentials: true });
   * ```
   */
  public enableCors(options?: CloudflareCorsOptions): void {
    this.cors = options ?? {};
  }

  /**
   * Wrap a route handler with API-version matching. The returned handler runs
   * the wrapped handler when the request's resolved version matches `version`,
   * otherwise calls `next()` to fall through to the next versioned handler
   * registered on the same route.
   * @param handler - The route handler to guard.
   * @param version - The version(s) this handler serves — a string, an array, or
   * `VERSION_NEUTRAL`.
   * @param versioningOptions - The active versioning strategy.
   * @returns A version-aware handler suitable for the route chain.
   * @example
   * ```ts
   * const guarded = adapter.applyVersionFilter(handler, '2', {
   *   type: VersioningType.HEADER,
   *   header: 'X-API-Version',
   * });
   * ```
   */
  public applyVersionFilter(
    handler: Handler,
    version: VersionValue,
    versioningOptions: VersioningOptions,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- the returned handler is an untyped Function
  ): (req: CloudflareRequest, res: CloudflareResponse, next: Next) => Function {
    const run = handler;
    return (req, res, next) => {
      const requested = CloudflareAdapter.resolveRequestedVersion(
        req,
        versioningOptions,
      );
      if (
        CloudflareAdapter.versionMatches(version, requested, versioningOptions)
      ) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type, @typescript-eslint/no-unsafe-type-assertion -- Nest expects an untyped Function return value, and the matched handler's result is passed through unchanged
        return run(req, res, next) as Function;
      }
      next();

      return () => undefined;
    };
  }

  /**
   * No-op on Cloudflare Workers. Static files are served by the platform's
   * `assets` binding configured in `wrangler.toml`, not by the adapter. The
   * method and its options type are kept for parity with other adapters.
   * @param _path - Ignored; assets are served by the Workers assets binding.
   * @param _options - Ignored; kept for parity with other adapters.
   * @example
   * ```ts
   * adapter.useStaticAssets('/public');
   * ```
   */
  public useStaticAssets(
    _path?: string,

    _options?: CloudflareStaticAssetsOptions,
  ): void {
    // static files are served by the Workers `assets` binding
  }

  /**
   * No-op on Cloudflare Workers — there is no server-side view engine. Return
   * strings or `Response` objects from controllers instead.
   * @example
   * ```ts
   * adapter.setViewEngine(); // no-op on Workers
   * ```
   */
  public setViewEngine(): void {}

  /**
   * Unsupported on Cloudflare Workers. Server-side template rendering has no
   * platform equivalent; controllers should return strings or `Response`
   * objects rather than render a view.
   * @throws Always — view rendering is not supported.
   * @example
   * ```ts
   * try {
   *   adapter.render();
   * } catch (error) {
   *   console.error(error);
   * }
   * ```
   */
  public render(): never {
    throw new Error('CloudflareAdapter: view rendering is not supported');
  }

  /**
   * Register a custom handler invoked when a request throws and no Nest
   * exception filter has already produced a response.
   * @param handler - Receives the thrown error and the request/response pair.
   * @example
   * ```ts
   * adapter.setErrorHandler((error, req, res) => adapter.end(res, error.message));
   * ```
   */
  public setErrorHandler(
    handler: (
      error: Error,
      req: CloudflareRequest,
      res: CloudflareResponse,
    ) => void,
  ): void {
    this.errorHandler = handler;
  }

  /**
   * Register a custom handler invoked when no registered route matches a
   * request, in place of the default JSON 404.
   * @param handler - Receives the request/response pair.
   * @example
   * ```ts
   * adapter.setNotFoundHandler((req, res) => adapter.end(res, 'missing'));
   * ```
   */
  public setNotFoundHandler(
    handler: (req: CloudflareRequest, res: CloudflareResponse) => void,
  ): void {
    this.notFoundHandler = handler;
  }

  /**
   * Identify this adapter to Nest core.
   * @returns The adapter type tag, `'fetch'`.
   * @example
   * ```ts
   * adapter.getType(); // 'fetch'
   * ```
   */
  public getType(): string {
    return 'fetch';
  }

  /**
   * Get the route bucket for a method, creating it on first use.
   * @param method - HTTP method.
   * @returns The bucket holding that method's routes.
   * @example
   * ```ts
   * const bucket = this.bucketFor('GET');
   * ```
   */
  private bucketFor(method: string): Bucket {
    const existing = this.buckets.get(method);
    if (existing) {
      return existing;
    }
    // eslint-disable-next-line tslop/no-bare-new-map -- the types come from the Bucket annotation on the binding
    const created: Bucket = { exact: new Map(), dynamic: [] };
    // eslint-disable-next-line functional/immutable-data -- the per-method route table is filled as routes register
    this.buckets.set(method, created);
    return created;
  }

  /**
   * Register a handler for a method/path, routing it to the exact-path map or
   * the parametric list depending on whether the path is dynamic.
   *
   * Nest's `AbstractHttpAdapter` types every verb as `(...args)`, so the
   * `(path, handler)` pair is narrowed here once rather than at each call site.
   * @param method - HTTP method.
   * @param args - The `(path, handler)` pair Nest supplies.
   * @example
   * ```ts
   * this.register('GET', ['/cats', handler]);
   * ```
   */
  private register(method: string, args: readonly unknown[]): void {
    const path: unknown = args.at(0);
    const handler: unknown = args.at(1);
    if (typeof path !== 'string' || !isHandler(handler)) {
      throw new TypeError('A route needs a string path and a handler function');
    }
    const bucket = this.bucketFor(method);
    if (isDynamic(path)) {
      // eslint-disable-next-line functional/immutable-data -- the per-method route table is filled as routes register
      bucket.dynamic.push({
        pattern: new URLPattern({ pathname: normalizePathPattern(path) }),
        handler,
      });
    } else {
      const existing = bucket.exact.get(path);
      if (existing) {
        // eslint-disable-next-line functional/immutable-data -- the per-method route table is filled as routes register
        existing.push(handler);
      } else {
        // eslint-disable-next-line functional/immutable-data -- the per-method route table is filled as routes register
        bucket.exact.set(path, [handler]);
      }
    }
  }

  /**
   * Run a chain of handlers (a versioned route's candidate list) as a
   * next-chain: each handler receives a `next` that advances to the following
   * one. The first handler that ends the response wins; if every handler calls
   * `next` without responding, the chain is exhausted and the caller treats it
   * as unmatched. A non-versioned route is a single-element chain and behaves
   * exactly as a lone handler would.
   *
   * Resolves `true` when a handler produced (or is producing) a response,
   * `false` when the chain fell through without anyone responding.
   * @param req - Adapter request shared by every handler in the chain.
   * @param res - Buffered response the chain writes into.
   * @param handlers - Candidate handler entries in registration order.
   * @returns `true` when a handler responded, `false` when the chain fell through.
   * @example
   * ```ts
   * const handled = await this.dispatchHandlers(req, res, match.handlers);
   * ```
   */
  private async dispatchHandlers(
    req: CloudflareRequest,
    res: BufferedResponse,
    handlers: HandlerEntry[],
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const dispatch = (index: number): void => {
        if (res.sent) {
          resolve(true);
          return;
        }
        if (index >= handlers.length) {
          resolve(false);
          return;
        }
        // eslint-disable-next-line functional/no-let -- one-shot guard so next() is honoured only once
        let advanced = false;
        const next: Next = (err) => {
          if (advanced) {
            return;
          }
          advanced = true;
          const reason: unknown = err;
          if (err) {
            reject(reason);
          } else {
            dispatch(index + 1);
          }
        };
        const settle = (): void => {
          // Once a handler returns without calling next(), it has "won" the
          // chain. It may have responded synchronously (res.sent), or it may be a
          // deferred-settle handler (@Res()/streaming) that produces its response
          // asynchronously after its returned promise resolves. In that case we
          // must await res.settled, exactly as the non-versioned path did, so
          // the dispatch promise settles and the request never hangs.
          if (advanced) {
            return;
          }
          if (res.sent) {
            resolve(true);
          } else {
            res.settled.then(() => resolve(true)).catch(reject);
          }
        };
        // Rebind req.params to THIS handler's params before invoking it, so a
        // later, differently-parameterized route in the same fall-through chain
        // sees its own param names rather than the first match's.
        const entry = handlers[index];
        // eslint-disable-next-line functional/immutable-data -- the matched route's params are exposed on the request, as Express does
        req.params = entry.params === EMPTY ? emptyRecord() : entry.params;
        try {
          const result = entry.handler(req, res, next);
          if (result instanceof Promise) {
            result.then(settle).catch(reject);
          } else {
            settle();
          }
        } catch (error) {
          reject(error);
        }
      };
      dispatch(0);
    });
  }

  /**
   * Match a request to its candidate handler chain, falling back from `HEAD`
   * to the `GET` routes (HEAD requests are served by GET handlers).
   * @param method - The request's HTTP method.
   * @param url - The parsed request URL.
   * @returns The match, or `null` when no route matches.
   * @example
   * ```ts
   * const match = this.matchRoute('GET', new URL(request.url));
   * ```
   */
  private matchRoute(method: string, url: URL): Match | null {
    const direct = this.matchInBucket(method, url);
    if (direct) {
      return direct;
    }
    if (method === 'HEAD') {
      return this.matchInBucket('GET', url);
    }
    return null;
  }

  /**
   * Match a URL within a single method's bucket: an O(1) exact-path lookup
   * first, then the parametric routes in registration order.
   * @param method - HTTP method whose bucket to search.
   * @param url - The parsed request URL.
   * @returns The match, or `null` when nothing in the bucket matches.
   * @example
   * ```ts
   * const match = this.matchInBucket('GET', new URL('https://example.com/cats/1'));
   * ```
   */
  private matchInBucket(method: string, url: URL): Match | null {
    const bucket = this.buckets.get(method);
    if (!bucket) {
      return null;
    }
    const exact = bucket.exact.get(url.pathname);
    if (exact) {
      return {
        handlers: exact.map((handler) => ({ handler, params: EMPTY })),
        params: EMPTY,
      };
    }
    const handlers: HandlerEntry[] = [];
    // eslint-disable-next-line functional/no-let -- tracks the first matched route's params while the routes are scanned
    let firstParams: Params = EMPTY;
    // eslint-disable-next-line functional/no-loop-statements -- matches each dynamic route in turn and keeps the first params
    for (const route of bucket.dynamic) {
      const matched = route.pattern.exec(url);
      if (matched) {
        // Each matched route carries ITS OWN params. Two distinct patterns
        // (e.g. `/users/:id` and `/users/:name`) can both match the same path
        // but bind different param names; sharing one params object across the
        // merged chain would feed later handlers the first route's params.
        // Drop unmatched optional groups (present as `undefined` on the
        // native runtime) so the exposed record stays truthful.
        const params: Params = Object.fromEntries(
          Object.entries(matched.pathname.groups).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        );
        // eslint-disable-next-line functional/immutable-data -- matched routes are collected in match order
        handlers.push({ handler: route.handler, params });
        if (firstParams === EMPTY) {
          firstParams = params;
        }
      }
    }
    return handlers.length > 0 ? { handlers, params: firstParams } : null;
  }

  /**
   * Build the adapter's {@link CloudflareRequest} from a native request,
   * parsing the body, query and cookies and exposing mutable param/query
   * records (never the frozen sentinel).
   * @param request - The native Web `Request`.
   * @param url - The parsed request URL.
   * @param params - Params from the matched route.
   * @returns The constructed adapter request.
   * @example
   * ```ts
   * const req = await this.buildRequest(request, url, {});
   * ```
   */
  private async buildRequest(
    request: Request,
    url: URL,
    params: Params,
  ): Promise<CloudflareRequest> {
    const parsed = await this.parseBody(request);
    return {
      raw: request,
      method: request.method,
      url: url.pathname + url.search,
      originalUrl: url.pathname + url.search,
      path: url.pathname,
      baseUrl: '',
      protocol: 'https',
      secure: true,
      ip: request.headers.get('cf-connecting-ip') ?? '',
      hostname: url.hostname,
      headers: headerProxy(request.headers),
      query: url.search ? parseQuery(url.searchParams) : emptyRecord(),
      // Never expose the frozen sentinel — middleware may write to req.params.
      params: params === EMPTY ? emptyRecord() : params,
      cookies: parseCookies(request.headers.get('cookie')),
      body: parsed.body,
      rawBody: parsed.rawBody,
      files: parsed.files,
      get: (name) => request.headers.get(name),
    };
  }

  /**
   * Natively parse a request body by content type — multipart form data, JSON,
   * URL-encoded form, or raw text — reading the underlying bytes exactly once.
   * @param request - The native Web `Request`.
   * @returns The parsed body, raw bytes (where applicable) and any files.
   * @example
   * ```ts
   * const { body, rawBody, files } = await this.parseBody(request);
   * ```
   */
  private async parseBody(request: Request): Promise<ParsedBody> {
    if (request.method === 'GET' || request.method === 'HEAD') {
      return { files: emptyRecord<File>() };
    }

    const contentType = request.headers.get('content-type') ?? '';

    if (contentType.includes('multipart/form-data')) {
      return parseMultipartBody(request);
    }

    // Read the exact bytes once.
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength === 0) {
      return { body: {}, files: emptyRecord<File>() };
    }

    // Retained so `{ rawBody: true }` semantics are honored.
    const rawBody = Buffer.from(buffer);
    const text = new TextDecoder().decode(buffer);

    if (contentType.includes('application/json')) {
      try {
        return { body: JSON.parse(text), rawBody, files: emptyRecord<File>() };
      } catch {
        return { body: text, rawBody, files: emptyRecord<File>() };
      }
    }
    if (contentType.includes('application/x-www-form-urlencoded')) {
      return {
        body: Object.fromEntries(new URLSearchParams(text)),
        rawBody,
        files: emptyRecord<File>(),
      };
    }
    return { body: text, rawBody, files: emptyRecord<File>() };
  }

  /**
   * Construct a fresh buffered {@link CloudflareResponse}, including the
   * internal `settled` promise that {@link handle} awaits for deferred-settle
   * handlers (e.g. `@Res()` controllers).
   * @returns The response object plus its `settled` promise.
   * @example
   * ```ts
   * const res = CloudflareAdapter.buildResponse();
   * res.json({ ok: true });
   * await res.settled;
   * ```
   */
  private static buildResponse(): BufferedResponse {
    const { promise, resolve } = Promise.withResolvers<void>();
    const headers = new Headers();
    const res: CloudflareResponse & { settled: Promise<void> } = {
      statusCode: 200,
      headersSent: false,
      body: null,
      sent: false,
      headers,
      settled: promise,
      settle: resolve,
      status(code) {
        // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
        res.statusCode = code;
        return res;
      },
      setHeader(name, value) {
        headers.set(name, value);
        return res;
      },
      getHeader(name) {
        return headers.get(name);
      },
      getSetCookie() {
        const nativeHeaders = headers as Headers & {
          getSetCookie?: () => string[];
        };
        if (typeof nativeHeaders.getSetCookie === 'function') {
          return nativeHeaders.getSetCookie();
        }
        const rawSetCookie = headers.get('set-cookie');
        return rawSetCookie ? [rawSetCookie] : [];
      },
      removeHeader(name) {
        headers.delete(name);
        return res;
      },
      send(body) {
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.headersSent = true;
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.sent = true;
        if (body === undefined || body === null) {
          // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
          res.body = null;
        } else if (isJsonBody(body)) {
          if (!headers.has('content-type')) {
            headers.set('content-type', 'application/json; charset=utf-8');
          }
          // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
          res.body = JSON.stringify(body);
        } else {
          // eslint-disable-next-line functional/immutable-data, @typescript-eslint/no-unsafe-type-assertion -- the buffered response is read back when the Web Response is built, and a body that is not a string or JSON value reaches here as a stream, blob, form data or byte buffer the Response constructor accepts
          res.body = body as BodyInit;
        }
        resolve();
      },
      json(body) {
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.headersSent = true;
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.sent = true;
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json; charset=utf-8');
        }
        // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
        res.body = JSON.stringify(body);
        resolve();
      },
      redirect(url, code = 302) {
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.headersSent = true;
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.sent = true;
        // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
        res.statusCode = code;
        headers.set('location', url);
        // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
        res.body = null;
        resolve();
      },
      end(message) {
        // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
        res.body = message ?? null;
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.sent = true;
        // eslint-disable-next-line functional/immutable-data -- Express-style flag that later handlers read to see the response is settled
        res.headersSent = true;
        resolve();
      },
      cookie(name, value, options = {}) {
        headers.append('Set-Cookie', serializeSetCookie(name, value, options));
        return res;
      },
      clearCookie(name, options = {}) {
        headers.append(
          'Set-Cookie',
          serializeSetCookie(name, '', {
            ...options,
            expires: new Date(0),
            maxAge: 0,
          }),
        );
        return res;
      },
    };
    return res;
  }

  /**
   * Run the middleware whose pattern matches the request path as an
   * error-aware connect chain: a `next(err)` skips forward to the next 4-arg
   * error handler, and the chain ends early once a middleware responds.
   * @param req - The adapter request.
   * @param res - The adapter response.
   * @param url - The parsed request URL used to select matching middleware.
   * @returns A promise that resolves when the chain settles, or rejects with an
   * unhandled error.
   * @example
   * ```ts
   * await this.runMiddleware(req, res, url);
   * ```
   */
  private async runMiddleware(
    req: CloudflareRequest,
    res: CloudflareResponse,
    url: URL,
  ): Promise<void> {
    const chain = this.middleware.filter(
      (entry) => entry.match === null || entry.match.test(url),
    );
    return new Promise((resolve, reject) => {
      const dispatch = (index: number, err?: unknown): void => {
        // The chain is error-aware: when a middleware calls next(err), we advance
        // carrying that error and skip forward to the next 4-arg Express error
        // handler, invoking it with the error. Only when no error handler remains
        // do we reject the outer promise (the generic catch-all 500).
        if (res.sent) {
          resolve();
          return;
        }
        if (index >= chain.length) {
          // Chain exhausted: if an unhandled error is still in flight, surface
          // it; otherwise the chain simply fell through to routing.
          const reason: unknown = err;
          if (err === undefined) {
            resolve();
          } else {
            reject(reason);
          }
          return;
        }
        const entry = chain[index];
        const isErrorHandler =
          'isExpressErrorMiddleware' in entry.fn &&
          entry.fn.isExpressErrorMiddleware === true;
        // While an error is in flight, run only error handlers; with no error,
        // run only normal middleware. Skip the rest without invoking them.
        if (err !== undefined && !isErrorHandler) {
          dispatch(index + 1, err);
          return;
        }
        if (err === undefined && isErrorHandler) {
          dispatch(index + 1);
          return;
        }
        const advancement = { advanced: false };
        const next: Next = (nextErr) => {
          if (advancement.advanced) {
            return;
          }
          // eslint-disable-next-line functional/immutable-data -- one-shot guard so next() is honoured only once
          advancement.advanced = true;
          // If an error handler advances without a new error, the error is
          // considered handled; carry forward `nextErr` otherwise.
          dispatch(index + 1, nextErr);
        };
        // The middleware may send the response while it runs, so read the flag afresh.
        const responded = (): boolean => res.sent;
        try {
          const result = entry.fn(req, res, next, err);
          if (result instanceof Promise) {
            // A middleware that responded without calling next() (e.g. a guard, or an
            // error handler that sent a response) ends here.
            result
              .then(() =>
                responded() && !advancement.advanced ? resolve() : undefined,
              )
              .catch(reject);
          } else if (responded() && !advancement.advanced) {
            resolve();
          } else {
            // The middleware has not responded yet, so the chain continues through next().
          }
        } catch (error) {
          reject(error);
        }
      };
      dispatch(0);
    });
  }

  /**
   * Build the response to a CORS preflight (`OPTIONS`) request, stamping the
   * allow-origin/methods/headers/credentials and appropriate `Vary` headers.
   * @param request - Incoming CORS preflight request to answer.
   * @returns The preflight `Response`.
   * @example
   * ```ts
   * return this.preflight(request);
   * ```
   */
  private preflight(request: Request): Response {
    const headers = new Headers();
    const cors = this.cors!;
    const allowOrigin = CloudflareAdapter.allowOrigin(cors, request);
    if (allowOrigin) {
      headers.set('access-control-allow-origin', allowOrigin);
    }
    // When the allow-origin is reflected (anything other than `*`), shared
    // caches must vary on the request to avoid cross-serving one origin's
    // ACAO header to another. Mirrors Nest's `cors` middleware on preflight.
    if (allowOrigin && allowOrigin !== '*') {
      headers.append('vary', 'Origin');
    }
    headers.append('vary', 'Access-Control-Request-Headers');
    if (cors.credentials) {
      headers.set('access-control-allow-credentials', 'true');
    }

    const allowMethods = (() => {
      if (Array.isArray(cors.methods)) {
        return cors.methods.join(',');
      }
      return cors.methods ?? 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS';
    })();
    headers.set('access-control-allow-methods', allowMethods);

    const allowHeaders = (() => {
      if (Array.isArray(cors.allowedHeaders)) {
        return cors.allowedHeaders.join(',');
      }
      return (
        cors.allowedHeaders ??
        request.headers.get('access-control-request-headers') ??
        '*'
      );
    })();
    headers.set('access-control-allow-headers', allowHeaders);

    if (cors.maxAge) {
      headers.set('access-control-max-age', String(cors.maxAge));
    }
    return new Response(null, {
      status: cors.optionsSuccessStatus ?? 204,
      headers,
    });
  }

  /**
   * Stamp CORS response headers (allow-origin, `Vary`, credentials, exposed
   * headers) onto the buffered response for non-preflight requests.
   * @param req - The adapter request (used to read the request origin).
   * @param res - The adapter response to write headers onto.
   * @example
   * ```ts
   * this.applyCors(req, res);
   * ```
   */
  private applyCors(req: CloudflareRequest, res: CloudflareResponse): void {
    if (!this.cors) {
      return;
    }
    const cors = this.cors;
    const allowOrigin = CloudflareAdapter.allowOrigin(cors, req.raw);
    if (allowOrigin) {
      res.setHeader('access-control-allow-origin', allowOrigin);
    }
    // A reflected (non-`*`) origin must set `Vary: Origin` so CDN/shared caches
    // don't serve one origin's allow-origin header to a different origin.
    if (allowOrigin && allowOrigin !== '*') {
      res.headers.append('vary', 'Origin');
    }
    if (cors.credentials) {
      res.setHeader('access-control-allow-credentials', 'true');
    }
    if (cors.exposedHeaders) {
      const exposed = Array.isArray(cors.exposedHeaders)
        ? cors.exposedHeaders.join(',')
        : cors.exposedHeaders;
      res.setHeader('access-control-expose-headers', exposed);
    }
  }

  /**
   * Build the 404 response.
   *
   * `corsRes` is the buffered response that {@link handle} already ran
   * {@link applyCors} against; its headers (Access-Control-Allow-Origin, Vary,
   * etc.) are carried onto the 404 so a cross-origin request to an unknown route
   * comes back as a clean 404 WITH CORS headers rather than an opaque CORS
   * failure — matching Express's `cors` middleware, which stamps ACAO before
   * routing.
   * @param request - The unmatched request.
   * @param url - The parsed request URL.
   * @param corsRes - The CORS-stamped buffered response whose headers to carry.
   * @returns The 404 `Response`.
   * @example
   * ```ts
   * return this.notFound(request, url);
   * ```
   */
  private notFound(
    request: Request,
    url: URL,
    corsRes?: CloudflareResponse,
  ): Response {
    if (this.notFoundHandler) {
      const res = CloudflareAdapter.buildResponse();
      CloudflareAdapter.mergeHeaders(corsRes, res);
      const req: CloudflareRequest = {
        raw: request,
        method: request.method,
        url: url.pathname + url.search,
        originalUrl: url.pathname + url.search,
        path: url.pathname,
        baseUrl: '',
        protocol: 'https',
        secure: true,
        hostname: url.hostname,
        headers: headerProxy(request.headers),
        query: url.search ? parseQuery(url.searchParams) : emptyRecord(),
        params: emptyRecord(),
        cookies: parseCookies(request.headers.get('cookie')),
        files: emptyRecord<File>(),
        get: (name) => request.headers.get(name),
      };
      this.notFoundHandler(req, res);
      return CloudflareAdapter.toResponse(res, request.method);
    }
    const headers = new Headers({
      'content-type': 'application/json; charset=utf-8',
    });
    if (corsRes) {
      // eslint-disable-next-line functional/no-loop-statements -- copies headers one by one onto the target response
      for (const [key, value] of corsRes.headers.entries()) {
        headers.append(key, value);
      }
    }
    return Response.json(
      {
        statusCode: 404,
        message: `Cannot ${request.method} ${url.pathname}`,
        error: 'Not Found',
      },
      {
        status: 404,
        headers,
      },
    );
  }

  /**
   * Compute the `Access-Control-Allow-Origin` value.
   *
   * When `cors.origin` is explicitly configured, an empty resolution from
   * {@link resolveOrigin} is a deliberate *deny* and must NOT be reflected —
   * returning `''` so the caller omits the header. Only when no origin is
   * configured at all do we fall back to reflecting the request origin / `*`.
   * @param cors - Active CORS options.
   * @param request - Incoming request whose origin is checked.
   * @returns The allow-origin value, `''` when denied, or `*`.
   * @example
   * ```ts
   * CloudflareAdapter.allowOrigin({ origin: '*' }, request); // '*'
   * ```
   */
  private static allowOrigin(
    cors: CloudflareCorsOptions,
    request: Request,
  ): string {
    const resolved = CloudflareAdapter.resolveOrigin(cors, request);
    if (resolved) {
      return resolved;
    }
    if (cors.origin !== undefined) {
      // Configured but denied — do not reflect a forbidden origin.
      return '';
    }
    return request.headers.get('origin') || '*';
  }

  /**
   * Resolve the `Access-Control-Allow-Origin` value the configured `origin`
   * rule yields for this request, returning `''` for a deny. Supports string,
   * boolean, RegExp, array and both function styles (value-returning and
   * Nest's callback form).
   * @param cors - The active CORS options.
   * @param request - The request being answered.
   * @returns The allowed origin, or `''` when denied.
   * @example
   * ```ts
   * CloudflareAdapter.resolveOrigin({ origin: ['https://app.example.com'] }, request);
   * ```
   */
  private static resolveOrigin(
    cors: CloudflareCorsOptions,
    request: Request,
  ): string {
    const requestOrigin = request.headers.get('origin') ?? '';
    if (typeof cors.origin === 'string') {
      return cors.origin;
    }
    if (typeof cors.origin === 'boolean') {
      return cors.origin ? requestOrigin || '*' : '';
    }
    if (cors.origin instanceof RegExp) {
      return cors.origin.test(requestOrigin) ? requestOrigin : '';
    }
    if (Array.isArray(cors.origin)) {
      return cors.origin.some((allowed) =>
        allowed instanceof RegExp
          ? allowed.test(requestOrigin)
          : allowed === requestOrigin,
      )
        ? requestOrigin
        : '';
    }
    if (typeof cors.origin === 'function') {
      const fn = cors.origin;
      // Nest's CustomOrigin is callback-style:
      // `(origin, cb: (err, allow) => void) => void`. Support both that and the
      // simpler value-returning form by branching on arity.
      if (fn.length >= 2) {
        // eslint-disable-next-line functional/no-let -- set by the origin callback that Nest's CustomOrigin calls
        let resolved = '';
        fn(requestOrigin, (_err, allow) => {
          resolved = originFromAllow(allow, requestOrigin);
        });
        return resolved;
      }
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the arity check above separates Nest's callback-style CustomOrigin from the value-returning form, which TypeScript cannot see
      const result = (fn as (o: string) => boolean | string)(requestOrigin);
      return originFromAllow(result, requestOrigin);
    }
    // Deny by default rather than reflecting `*`, so a misconfigured/unknown
    // origin form cannot silently allow every origin.
    return '';
  }

  /**
   * Copy every header from `from` onto `to` (used to preserve CORS on 404s).
   * @param from - Source response whose headers to copy, or `undefined`.
   * @param to - Destination response to append the headers onto.
   * @example
   * ```ts
   * CloudflareAdapter.mergeHeaders(corsRes, res);
   * ```
   */
  private static mergeHeaders(
    from: CloudflareResponse | undefined,
    to: CloudflareResponse,
  ): void {
    if (!from) {
      return;
    }
    // eslint-disable-next-line functional/no-loop-statements -- copies headers one by one onto the target response
    for (const [key, value] of from.headers.entries()) {
      to.headers.append(key, value);
    }
  }

  /**
   * Serialize the buffered {@link CloudflareResponse} into a native Web
   * `Response`, nulling the body where the runtime forbids one (HEAD, and
   * 1xx/204/205/304 statuses).
   * @param res - The buffered response.
   * @param method - The request method, used to suppress the body for `HEAD`.
   * @returns The native `Response`.
   * @example
   * ```ts
   * return CloudflareAdapter.toResponse(res, 'GET');
   * ```
   */
  private static toResponse(
    res: CloudflareResponse,
    method?: string,
  ): Response {
    // The Workers runtime (and the Fetch spec) forbid a non-null body on these
    // statuses and on HEAD; passing one throws. Null it out instead.
    const noBody = method === 'HEAD' || isNullBodyStatus(res.statusCode);
    return new Response(noBody ? null : res.body, {
      status: res.statusCode,
      headers: res.headers,
    });
  }

  /**
   * Build the URLPattern that decides whether a piece of middleware runs for a
   * given request path. Returns `null` (always-run) for the whole-app forms
   * Nest emits, and otherwise mounts the path as an Express-style PREFIX so
   * `use('/api', mw)` runs for `/api` AND every sub-path (`/api/users`).
   * @param path - The middleware mount path, or `null` for whole-app middleware.
   * @returns The gating pattern, or `null` if the middleware always runs.
   * @example
   * ```ts
   * const pattern = CloudflareAdapter.middlewarePattern('/api'); // matches /api and /api/users
   * ```
   */
  private static middlewarePattern(
    path: string | null,
  ): URLPatternInstance | null {
    if (!path || WHOLE_APP_MOUNTS.has(path)) {
      return null;
    }
    const normalized = normalizePathPattern(path);
    // Mount (prefix) semantics: a path-scoped middleware must run for the mount
    // path itself AND every nested sub-path (`/api` -> `/api`, `/api/users`).
    // A trailing optional named wildcard segment does exactly that and still
    // matches the bare mount path. If the path already ends in a wildcard
    // (a normalized catch-all like `/cats/:path*`), it already prefix-matches —
    // appending another would be redundant.
    const pattern = normalized.endsWith('*')
      ? normalized
      : `${normalized}/:__mwRest*`;
    return new URLPattern({ pathname: pattern });
  }

  /**
   * Resolve the version requested by the client per the configured versioning
   * strategy. URI versioning needs no resolution here — the version is already
   * baked into the matched path — so it is treated as always-matching.
   * @param req - Adapter request carrying the version hint.
   * @param options - Active versioning strategy.
   * @returns The requested version(s), or `null` when the request supplies none.
   * @example
   * ```ts
   * CloudflareAdapter.resolveRequestedVersion(req, {
   *   type: VersioningType.HEADER,
   *   header: 'X-API-Version',
   * });
   * ```
   */
  private static resolveRequestedVersion(
    req: CloudflareRequest,
    options: VersioningOptions,
  ): string | string[] | null {
    switch (options.type) {
      case VersioningType.HEADER: {
        return req.get(options.header);
      }
      case VersioningType.MEDIA_TYPE: {
        const parameter = (req.get('accept') ?? '')
          .split(';')
          .map((part) => part.trim())
          .find((part) => part.startsWith(options.key));
        return parameter ? parameter.slice(options.key.length) : null;
      }
      case VersioningType.CUSTOM: {
        return options.extractor(req);
      }
      default: {
        return null;
      }
    }
  }

  /**
   * Decide whether a handler registered for `version` should serve a request
   * whose resolved version is `requested`.
   * @param version - The version(s) the handler serves.
   * @param requested - The version resolved from the request, or `null` if the
   * request supplied none.
   * @param options - The active versioning strategy.
   * @returns `true` when the handler matches the requested version.
   * @example
   * ```ts
   * CloudflareAdapter.versionMatches('2', '2', {
   *   type: VersioningType.HEADER,
   *   header: 'X-API-Version',
   * });
   * ```
   */
  private static versionMatches(
    version: VersionValue,
    requested: string | string[] | null,
    options: VersioningOptions,
  ): boolean {
    // URI versioning is already resolved by the path match.
    if (options.type === VersioningType.URI) {
      return true;
    }
    const versions = Array.isArray(version) ? version : [version];
    const requestedList = (() => {
      if (requested === null) {
        return [];
      }
      if (Array.isArray(requested)) {
        return requested;
      }
      return [requested];
    })();
    // No version supplied by the request: VERSION_NEUTRAL acts as a wildcard.
    if (requestedList.length === 0) {
      return versions.includes(VERSION_NEUTRAL);
    }
    // A concrete version WAS supplied: match only on an exact version overlap;
    // VERSION_NEUTRAL in the array is ignored here (matches Nest core).
    return versions.some(
      (v) => typeof v === 'string' && requestedList.includes(v),
    );
  }
}

/**
 * Back-compat alias. The adapter was previously named `FetchAdapter`; the
 * public surface is unchanged.
 */
export { CloudflareAdapter as FetchAdapter };
