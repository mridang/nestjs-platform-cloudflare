import type {
  CloudflareRequest,
  CloudflareResponse,
} from '../adapters/cloudflare-adapter.js';

/** A single header value, or several values for a repeated header. */
export type HeaderValue = string | string[];

/** A header value, or `undefined` when the header is absent. */
export type OptionalHeaderValue = HeaderValue | undefined;

/** Values accepted by the `sameSite` cookie attribute, besides a boolean. */
export type SameSiteValue = 'lax' | 'strict' | 'none';

/**
 * Express-compatible request object.
 *
 * Presents an Express `Request`-shaped surface backed by a
 * {@link CloudflareRequest}, so Express middleware can read request data and
 * call the usual accessor methods unchanged.
 */
export interface ExpressCompatRequest {
  /** HTTP method of the request (e.g. `GET`, `POST`). */
  method: string;
  /** Request URL including path and query string. */
  url: string;
  /** Original request URL before any internal rewriting. */
  originalUrl: string;
  /** Mount path the request was matched under (empty for the root app). */
  baseUrl: string;
  /** Request path without the query string. */
  path: string;
  /** Host name derived from the request URL. */
  hostname: string;
  /** Client IP address, when available. */
  ip: string | undefined;
  /** Request protocol (`http` or `https`). */
  protocol: string;
  /** Whether the request was made over a secure (TLS) connection. */
  secure: boolean;
  /** Request headers, lower-cased and grouped (array for repeated keys). */
  headers: Record<string, OptionalHeaderValue>;

  /** Route parameters extracted from the matched path. */
  params: Record<string, string | undefined>;
  /** Parsed query string, with repeated keys collected into arrays. */
  query: Record<string, string | string[]>;
  /** Parsed request body. */
  body: unknown;

  /**
   * Return a request header value by name (case-insensitive).
   * @param name - Header name.
   * @returns The header value, or `undefined` if absent.
   */
  get(name: string): string | undefined;

  /**
   * Alias for {@link ExpressCompatRequest.get}.
   * @param name - Header name.
   * @returns The header value, or `undefined` if absent.
   */
  header(name: string): string | undefined;

  /**
   * Test whether the request's `Content-Type` matches the given type(s).
   * @param type - Type or list of types to test against.
   * @returns The matched type, `false` if none match, or `null` if no
   * `Content-Type` is present.
   */
  is(type: string | string[]): string | false | null;

  /**
   * Negotiate the best response type against the `Accept` header.
   * @param types - Candidate types in preference order.
   * @returns The best matching type, or `false` if none are acceptable.
   */
  accepts(...types: string[]): string | false;

  /**
   * Negotiate the best encoding against the `Accept-Encoding` header.
   * @param encodings - Candidate encodings in preference order.
   * @returns The best matching encoding, or `false` if none are acceptable.
   */
  acceptsEncodings(...encodings: string[]): string | false;

  /**
   * Negotiate the best charset against the `Accept-Charset` header.
   * @param charsets - Candidate charsets in preference order.
   * @returns The best matching charset, or `false` if none are acceptable.
   */
  acceptsCharsets(...charsets: string[]): string | false;

  /**
   * Negotiate the best language against the `Accept-Language` header.
   * @param langs - Candidate languages in preference order.
   * @returns The best matching language, or `false` if none are acceptable.
   */
  acceptsLanguages(...langs: string[]): string | false;

  /** The underlying native Web `Request`. */
  raw: Request;

  /** Parsed request cookies keyed by name. */
  cookies?: Record<string, string>;
  /** Parsed signed cookies keyed by name. */
  signedCookies?: Record<string, string>;
  /** Whether the response is still fresh relative to the request's validators. */
  fresh?: boolean;
  /** Inverse of {@link ExpressCompatRequest.fresh}. */
  stale?: boolean;
  /** Whether the request was made via XMLHttpRequest. */
  xhr?: boolean;
  /** Subdomains of the host name, ordered from the outermost label inward. */
  subdomains?: string[];

  /** Index signature for arbitrary properties Express middleware may attach. */
  [key: string]: unknown;
}

/**
 * Express-compatible response object.
 *
 * Presents an Express `Response`-shaped surface backed by a
 * {@link CloudflareResponse}, exposing both the Express helper methods and the
 * Node `http.ServerResponse` methods (`setHeader`/`getHeader`) that middleware
 * such as `helmet` call directly.
 */
export interface ExpressCompatResponse {
  /** HTTP status code to send. */
  statusCode: number;
  /** Reason phrase associated with the status code. */
  statusMessage: string;
  /** Whether the response headers have been committed. */
  headersSent: boolean;

  /**
   * Set the response status code.
   * @param code - HTTP status code.
   * @returns This response, for chaining.
   */
  status(code: number): this;

  /**
   * Set the status code and send its standard reason phrase as the body.
   * @param code - HTTP status code.
   * @returns This response, for chaining.
   */
  sendStatus(code: number): this;

  /**
   * Set one header, or many headers from an object.
   * @param field - Header name, or a map of header names to values.
   * @param value - Header value when `field` is a string.
   * @returns This response, for chaining.
   */
  set(field: string, value: string | string[]): this;
  set(field: Record<string, string | string[]>): this;

  /**
   * Get or set a header depending on whether `value` is supplied.
   * @param field - Header name.
   * @param value - Value to set; omit to read the current value.
   * @returns This response when setting, or the header value when reading.
   */
  header(field: string, value?: string | string[]): this | OptionalHeaderValue;

  /**
   * Read a response header value.
   * @param field - Header name.
   * @returns The header value, or `undefined` if absent.
   */
  get(field: string): OptionalHeaderValue;

  /**
   * Append a value to a header without replacing existing values.
   * @param field - Header name.
   * @param value - Value(s) to append.
   * @returns This response, for chaining.
   */
  append(field: string, value: string | string[]): this;

  /**
   * Node `http.ServerResponse`-style header setter (replace semantics).
   * @param field - Header name.
   * @param value - Header value(s).
   */
  setHeader(field: string, value: string | number | string[]): void;

  /**
   * Node `http.ServerResponse`-style header getter.
   * @param field - Header name.
   * @returns The header value, or `undefined` if absent.
   */
  getHeader(field: string): number | OptionalHeaderValue;

  /**
   * Node `http.ServerResponse`-style header remover.
   * @param field - Header name.
   */
  removeHeader(field: string): void;

  /**
   * Send a response body, inferring `Content-Type` from its kind.
   * @param body - Body to send.
   * @returns This response, for chaining.
   */
  send(body?: unknown): this;

  /**
   * Send a JSON response body.
   * @param body - Value to serialize as JSON.
   * @returns This response, for chaining.
   */
  json(body?: unknown): this;

  /**
   * Send a JSONP response body (currently serialized as plain JSON).
   * @param body - Value to serialize.
   * @returns This response, for chaining.
   */
  jsonp(body?: unknown): this;

  /**
   * End the response, optionally writing a final chunk.
   * @param data - Optional final body chunk.
   * @param encoding - Accepted for parity; ignored.
   * @returns This response, for chaining.
   */
  end(data?: unknown, encoding?: string): this;

  /**
   * Redirect the client to a URL.
   * @param url - Target URL.
   */
  redirect(url: string): void;
  /**
   * Redirect the client to a URL with a status code.
   * @param status - Status code for the redirect.
   * @param url - Target URL.
   */
  redirect(status: number, url: string): void;

  /**
   * Set `Content-Type` from a type name or full MIME type.
   * @param type - Shorthand (e.g. `json`) or a full MIME type.
   * @returns This response, for chaining.
   */
  type(type: string): this;

  /**
   * Alias for {@link ExpressCompatResponse.type}.
   * @param type - Shorthand or full MIME type.
   * @returns This response, for chaining.
   */
  contentType(type: string): this;

  /**
   * Append a `Set-Cookie` header for the given cookie.
   * @param name - Cookie name.
   * @param value - Cookie value.
   * @param options - Cookie attributes.
   * @returns This response, for chaining.
   */
  cookie(name: string, value: string, options?: CookieOptions): this;

  /**
   * Append a `Set-Cookie` header that expires the named cookie.
   * @param name - Cookie name.
   * @param options - Cookie attributes used when clearing.
   * @returns This response, for chaining.
   */
  clearCookie(name: string, options?: CookieOptions): this;

  /**
   * Set the `Location` header.
   * @param url - Location URL.
   * @returns This response, for chaining.
   */
  location(url: string): this;

  /**
   * Set the `Link` header from a relation-to-URL map.
   * @param links - Map of link relations to URLs.
   * @returns This response, for chaining.
   */
  links(links: Record<string, string>): this;

  /**
   * Append a field to the `Vary` header.
   * @param field - Header field to vary on.
   * @returns This response, for chaining.
   */
  vary(field: string): this;

  /**
   * Run the content-negotiation branch matching the request's `Accept` header.
   * @param object - Map of types to handlers, with an optional `default`.
   * @returns This response, for chaining.
   */
  format(object: Record<string, () => void>): this;

  /** Index signature for arbitrary properties Express middleware may attach. */
  [key: string]: unknown;
}

/**
 * Attributes for a `Set-Cookie` header, mirroring Express's cookie options.
 */
export interface CookieOptions {
  /** `Domain` attribute scoping the cookie to a host. */
  domain?: string;
  /** Custom encoder applied to the cookie value. */
  encode?: (value: string) => string;
  /** Absolute expiry date (`Expires` attribute). */
  expires?: Date;
  /** Whether to set the `HttpOnly` attribute. */
  httpOnly?: boolean;
  /** Relative lifetime in seconds (`Max-Age` attribute). */
  maxAge?: number;
  /** `Path` attribute scoping the cookie (defaults to `/`). */
  path?: string;
  /** `SameSite` attribute; `true` maps to `Strict`. */
  sameSite?: boolean | SameSiteValue;
  /** Whether to set the `Secure` attribute. */
  secure?: boolean;
  /** Whether the cookie should be signed. */
  signed?: boolean;
}

/**
 * Express `next` callback. Calling it with an error advances to the next error
 * handler; calling it without one advances to the next middleware.
 */
export type ExpressNextFunction = (err?: unknown) => void;

/**
 * Signature of a standard (3-argument) Express middleware function.
 */
export type ExpressMiddleware = (
  req: ExpressCompatRequest,
  res: ExpressCompatResponse,
  next: ExpressNextFunction,
) => void | Promise<void>;

/**
 * Signature of a 4-argument Express error-handling middleware function.
 */
export type ExpressErrorMiddleware = (
  err: unknown,
  req: ExpressCompatRequest,
  res: ExpressCompatResponse,
  next: ExpressNextFunction,
) => void | Promise<void>;

/** Standard HTTP reason phrases keyed by status code. */
// eslint-disable-next-line tslop/no-known-value-widening -- looked up by an arbitrary status code or extension, so it stays an open dictionary
const STATUS_MESSAGES: Record<number, string> = {
  100: 'Continue',
  101: 'Switching Protocols',
  102: 'Processing',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  206: 'Partial Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/**
 * Convert native `Headers` into a plain object keyed by lower-cased header
 * name, collecting repeated headers into arrays.
 * @param headers - Native Web `Headers` to convert.
 * @returns A plain headers object.
 */
function headersToObject(
  headers: Headers,
): Record<string, string | string[] | undefined> {
  const result: Record<string, string | string[] | undefined> = {};
  // eslint-disable-next-line functional/no-loop-statements -- folds repeated headers into arrays as it goes
  for (const [key, value] of headers.entries()) {
    const existing = result[key.toLowerCase()];
    if (existing) {
      if (Array.isArray(existing)) {
        // eslint-disable-next-line functional/immutable-data -- builds the header record from entries that may repeat
        existing.push(value);
      } else {
        // eslint-disable-next-line functional/immutable-data -- builds the header record from entries that may repeat
        result[key.toLowerCase()] = [existing, value];
      }
    } else {
      // eslint-disable-next-line functional/immutable-data -- builds the header record from entries that may repeat
      result[key.toLowerCase()] = value;
    }
  }
  // eslint-disable-next-line tslop/no-known-value-widening -- returned as an open header record because header names are arbitrary
  return result;
}

/**
 * Parse an `Accept`-family header and pick the best match among candidate
 * types, honouring `q` weights and `*`/`type/*` wildcards.
 * @param acceptHeader - The raw header value, or `undefined` if absent.
 * @param types - Candidate types in caller preference order.
 * @returns The best matching type, or `false` if none are acceptable.
 */
function parseAccept(
  acceptHeader: string | undefined,
  types: string[],
): string | false {
  if (!acceptHeader || types.length === 0) {
    return false;
  }

  const accepts = acceptHeader
    .split(',')
    .map((part) => {
      const [type, ...params] = part.trim().split(';');
      // eslint-disable-next-line functional/no-let -- running quality value read from the Accept parameters
      let quality = 1;
      // eslint-disable-next-line functional/no-loop-statements -- scans the Accept parameters for the quality value
      for (const parameter of params) {
        const [key, value] = parameter.trim().split('=');
        if (key === 'q') {
          quality = Number.parseFloat(value) || 1;
        }
      }
      return { type: type.trim(), quality };
    })
    .toSorted((a, b) => b.quality - a.quality);

  // eslint-disable-next-line functional/no-loop-statements -- walks the offered types in preference order and returns on the first match
  for (const accept of accepts) {
    // eslint-disable-next-line functional/no-loop-statements -- walks the offered types in preference order and returns on the first match
    for (const type of types) {
      if (
        accept.type === '*/*' ||
        accept.type === type ||
        (accept.type.endsWith('/*') &&
          type.startsWith(accept.type.slice(0, -1)))
      ) {
        return type;
      }
    }
  }

  return false;
}

/**
 * Serialize a cookie name/value pair plus attributes into a `Set-Cookie` value.
 * @param name - Cookie name.
 * @param value - Cookie value.
 * @param options - Cookie attributes.
 * @returns The serialized `Set-Cookie` header value.
 */
function serializeCookie(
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
    options.maxAge === undefined ? '' : `; Max-Age=${options.maxAge}`,
    options.domain ? `; Domain=${options.domain}` : '',
    options.path ? `; Path=${options.path}` : '; Path=/',
    options.expires ? `; Expires=${options.expires.toUTCString()}` : '',
    options.httpOnly ? '; HttpOnly' : '',
    options.secure ? '; Secure' : '',
    sameSite ? `; SameSite=${sameSite}` : '',
  ].join('');
}

/**
 * Build an Express-compatible request wrapper over a {@link CloudflareRequest}.
 * @param cfReq - The adapter request to wrap.
 * @returns An Express-shaped request that reads from `cfReq`.
 */
export function createExpressRequest(
  cfReq: CloudflareRequest,
): ExpressCompatRequest {
  const headersObject = headersToObject(cfReq.headers);

  const cookieHeader = cfReq.headers.get('cookie') || '';
  // eslint-disable-next-line tslop/no-known-value-widening -- open record keyed by arbitrary cookie names
  const cookies: Record<string, string> = { ...cfReq.cookies };
  // eslint-disable-next-line functional/no-loop-statements -- parses each cookie pair in turn
  for (const cookie of cookieHeader.split(';')) {
    const [name, ...valueParts] = cookie.trim().split('=');
    if (name) {
      // eslint-disable-next-line functional/immutable-data -- builds the cookie record from the Cookie header
      cookies[decodeURIComponent(name.trim())] = decodeURIComponent(
        valueParts.join('='),
      );
    }
  }

  const req: ExpressCompatRequest = {
    method: cfReq.method,
    url: cfReq.originalUrl || cfReq.path || '/',
    originalUrl: cfReq.originalUrl || cfReq.path || '/',
    baseUrl: cfReq.baseUrl || '',
    path: cfReq.path || '/',
    hostname: cfReq.hostname || '',
    ip: cfReq.ip,
    protocol: cfReq.protocol || 'https',
    secure: cfReq.secure ?? true,
    headers: headersObject,

    // Shallow-copy so middleware can safely mutate these (query sanitizers,
    // param injectors, etc.) without hitting the adapter's frozen empty
    // sentinel — `Cannot add property X, object is not extensible`.
    params: { ...cfReq.params },
    query: { ...cfReq.query },
    body: cfReq.body,

    raw: cfReq.raw,

    cookies,
    signedCookies: {},

    xhr:
      cfReq.headers.get('x-requested-with')?.toLowerCase() === 'xmlhttprequest',
    subdomains: cfReq.hostname?.split('.').slice(0, -2).toReversed() ?? [],

    get(name: string): string | undefined {
      const key = name.toLowerCase();
      const value = headersObject[key];
      return Array.isArray(value) ? value[0] : value;
    },

    header(name: string): string | undefined {
      return req.get(name);
    },

    // eslint-disable-next-line sonarjs/function-return-type -- mirrors Express's req.is(), which returns string, false or null
    is(type: string | string[]): string | false | null {
      const contentType = cfReq.headers.get('content-type');
      if (!contentType) {
        return null;
      }

      const types = Array.isArray(type) ? type : [type];
      // eslint-disable-next-line functional/no-loop-statements -- walks the offered types in preference order and returns on the first match
      for (const candidate of types) {
        if (
          contentType.includes(candidate) ||
          contentType.includes(candidate.replace('/', ''))
        ) {
          return candidate;
        }
      }
      return false;
    },

    accepts(...types: string[]): string | false {
      return parseAccept(cfReq.headers.get('accept') || undefined, types);
    },

    acceptsEncodings(...encodings: string[]): string | false {
      return parseAccept(
        cfReq.headers.get('accept-encoding') || undefined,
        encodings,
      );
    },

    acceptsCharsets(...charsets: string[]): string | false {
      return parseAccept(
        cfReq.headers.get('accept-charset') || undefined,
        charsets,
      );
    },

    acceptsLanguages(...langs: string[]): string | false {
      return parseAccept(
        cfReq.headers.get('accept-language') || undefined,
        langs,
      );
    },
    fresh: false,
    stale: true,
  };

  // Freshness must be computed by comparing the request's conditional headers
  // against the RESPONSE's ETag/Last-Modified — the mere presence of
  // If-Modified-Since / If-None-Match does NOT make a request fresh. We have no
  // response validators to compare against here, so use Express's safe default
  // (no validators compared => not fresh) rather than deriving truthiness from
  // request header presence, which wrongly 304s every conditional GET.

  return req;
}

/**
 * Set a header to one value or to an array of values, replacing any prior value.
 * Node's setHeader has REPLACE semantics: an array discards the previous list.
 * @param cfRes - The adapter response to write to.
 * @param name - The header name.
 * @param value - A single value, or the list to append after removing the header.
 */
function setHeaderValue(
  cfRes: CloudflareResponse,
  name: string,
  value: string | string[],
): void {
  if (Array.isArray(value)) {
    cfRes.removeHeader(name);
    // eslint-disable-next-line functional/no-loop-statements -- appends each array item as its own header value
    for (const item of value) {
      cfRes.headers.append(name, item);
    }
  } else {
    cfRes.setHeader(name, value);
  }
}

/**
 * Build an Express-compatible response wrapper over a {@link CloudflareResponse}.
 * @param cfRes - The adapter response to wrap.
 * @returns An Express-shaped response that writes through to `cfRes`.
 */
export function createExpressResponse(
  cfRes: CloudflareResponse,
): ExpressCompatResponse {
  // eslint-disable-next-line functional/no-let -- status text chosen from the table or the argument
  let statusMessage = 'OK';

  const res: ExpressCompatResponse = {
    get statusCode() {
      return cfRes.statusCode;
    },
    set statusCode(code: number) {
      // eslint-disable-next-line functional/immutable-data -- the buffered response is read back when the Web Response is built
      cfRes.statusCode = code;
      statusMessage = STATUS_MESSAGES[code] || 'Unknown';
    },
    get statusMessage() {
      return statusMessage;
    },
    set statusMessage(msg: string) {
      statusMessage = msg;
    },
    get headersSent() {
      return cfRes.headersSent;
    },

    status(code: number) {
      cfRes.status(code);
      statusMessage = STATUS_MESSAGES[code] || 'Unknown';
      return res;
    },

    sendStatus(code: number) {
      res.status(code);
      cfRes.send(STATUS_MESSAGES[code] || String(code));
      return res;
    },

    set(
      field: string | Record<string, string | string[]>,
      value?: string | string[],
    ) {
      if (typeof field === 'object') {
        // eslint-disable-next-line functional/no-loop-statements -- sets each header of the object in turn
        for (const [key, headerValue] of Object.entries(field)) {
          setHeaderValue(cfRes, key, headerValue);
        }
      } else if (value === undefined) {
        // No value to set and no header map given: nothing to do.
      } else {
        setHeaderValue(cfRes, field, value);
      }
      return res;
    },

    // eslint-disable-next-line sonarjs/function-return-type -- mirrors Express's res.header(), a getter when called without a value and a chainable setter otherwise
    header(
      field: string,
      value?: string | string[],
    ): OptionalHeaderValue | ExpressCompatResponse {
      if (value === undefined) {
        return res.get(field);
      }
      return res.set(field, value);
    },

    // eslint-disable-next-line sonarjs/function-return-type -- mirrors Express's res.get, which returns string, string[] or undefined
    get(field: string) {
      if (field.toLowerCase() === 'set-cookie') {
        // Express returns Set-Cookie as string[]; never comma-join it.
        const cookies = cfRes.getSetCookie();
        return cookies.length > 0 ? cookies : undefined;
      }
      return cfRes.getHeader(field) || undefined;
    },

    // Node http.ServerResponse-style header methods. Middleware such as
    // helmet call these directly rather than the Express `set`/`get` helpers.
    setHeader(field: string, value: string | number | string[]) {
      if (Array.isArray(value)) {
        // Node's setHeader has REPLACE semantics: a second setHeader() with an
        // array must discard the previous list, not append onto it.
        cfRes.removeHeader(field);
        // eslint-disable-next-line functional/no-loop-statements -- appends each array item as its own header value
        for (const v of value) {
          cfRes.headers.append(field, v);
        }
      } else {
        cfRes.setHeader(field, String(value));
      }
    },

    // eslint-disable-next-line sonarjs/function-return-type -- mirrors Express's getHeader, which returns string, string[] or undefined
    getHeader(field: string): OptionalHeaderValue {
      if (field.toLowerCase() === 'set-cookie') {
        // Node/Express return Set-Cookie as string[]. Set-Cookie values contain
        // commas (Expires=Wed, 01 ...), so a comma-joined string is unparseable.
        const cookies = cfRes.getSetCookie();
        return cookies.length > 0 ? cookies : undefined;
      }
      return cfRes.getHeader(field) ?? undefined;
    },

    removeHeader(field: string) {
      cfRes.removeHeader(field);
    },

    append(field: string, value: string | string[]) {
      if (Array.isArray(value)) {
        // eslint-disable-next-line functional/no-loop-statements -- appends each array item as its own header value
        for (const v of value) {
          cfRes.headers.append(field, v);
        }
      } else {
        cfRes.headers.append(field, value);
      }
      return res;
    },

    send(body?: unknown) {
      if (body === undefined) {
        cfRes.end();
      } else if (typeof body === 'string') {
        if (!cfRes.getHeader('Content-Type')) {
          cfRes.setHeader('Content-Type', 'text/html; charset=utf-8');
        }
        cfRes.send(body);
      } else if (Buffer.isBuffer(body)) {
        if (!cfRes.getHeader('Content-Type')) {
          cfRes.setHeader('Content-Type', 'application/octet-stream');
        }

        cfRes.send(body);
      } else if (typeof body === 'object') {
        return res.json(body);
      } else if (typeof body === 'number' || typeof body === 'boolean') {
        cfRes.send(String(body));
      } else {
        throw new TypeError('Cannot send a value of this type');
      }
      return res;
    },

    json(body?: unknown) {
      cfRes.json(body);
      return res;
    },

    jsonp(body?: unknown) {
      // For JSONP we would wrap in a callback; send as JSON for now.
      cfRes.json(body);
      return res;
    },

    end(data?: unknown) {
      if (data === undefined) {
        cfRes.end();
      } else {
        cfRes.end(typeof data === 'string' ? data : JSON.stringify(data));
      }
      return res;
    },

    redirect(statusOrUrl: number | string, url?: string) {
      if (typeof statusOrUrl === 'number' && url) {
        cfRes.redirect(url, statusOrUrl);
      } else if (typeof statusOrUrl === 'string') {
        cfRes.redirect(statusOrUrl, 302);
      } else {
        // Neither a status with a URL nor a bare URL: nothing to redirect to.
      }
    },

    type(type: string) {
      // eslint-disable-next-line tslop/no-known-value-widening -- looked up by an arbitrary status code or extension, so it stays an open dictionary
      const mimeTypes: Record<string, string> = {
        html: 'text/html',
        json: 'application/json',
        xml: 'application/xml',
        text: 'text/plain',
        js: 'application/javascript',
        css: 'text/css',
      };
      const contentType = mimeTypes[type] || type;
      cfRes.setHeader('Content-Type', contentType);
      return res;
    },

    contentType(type: string) {
      return res.type(type);
    },

    cookie(name: string, value: string, options: CookieOptions = {}) {
      const cookieString = serializeCookie(name, value, options);
      cfRes.headers.append('Set-Cookie', cookieString);
      return res;
    },

    clearCookie(name: string, options: CookieOptions = {}) {
      const clearOptions = { ...options, expires: new Date(0), maxAge: 0 };
      return res.cookie(name, '', clearOptions);
    },

    location(url: string) {
      cfRes.setHeader('Location', url);
      return res;
    },

    links(links: Record<string, string>) {
      const linkHeader = Object.entries(links)
        .map(([relationship, href]) => `<${href}>; rel="${relationship}"`)
        .join(', ');
      cfRes.setHeader('Link', linkHeader);
      return res;
    },

    vary(field: string) {
      const existing = cfRes.getHeader('Vary');
      if (existing) {
        cfRes.setHeader('Vary', `${existing}, ${field}`);
      } else {
        cfRes.setHeader('Vary', field);
      }
      return res;
    },

    format(object: Partial<Record<string, () => void>>) {
      const accept = cfRes.headers.get('Accept') || '*/*';
      const types = Object.keys(object);
      const matched = parseAccept(accept, types);

      if (matched && object[matched]) {
        object[matched]();
      } else if (object.default) {
        object.default();
      } else {
        // No handler matched the Accept header and there is no default.
      }
      return res;
    },
  };

  return res;
}

/**
 * A wrapped Express middleware as the adapter's middleware chain runs it.
 *
 * The chain-level `next` may carry an error so that a normal middleware's
 * `next(err)` can be routed forward to a downstream 4-arg error handler rather
 * than aborting the whole chain. The wrapped function therefore accepts an
 * optional incoming `err`, and is tagged with `isExpressErrorMiddleware`
 * so the chain knows whether to feed it the propagated error.
 */
export type WrappedExpressMiddleware = ((
  req: CloudflareRequest,
  res: CloudflareResponse,
  next: (err?: unknown) => void,
  err?: unknown,
) => Promise<void>) & {
  /** Whether the wrapped middleware is a 4-argument error handler. */
  readonly isExpressErrorMiddleware: boolean;
};

/**
 * Tells whether an Express middleware is a 4-argument error handler, which
 * Express itself decides by the function's arity.
 * @param middleware - The Express middleware or error handler.
 * @returns True when the function declares four or more parameters.
 * @example
 * ```ts
 * hasErrorArity((err, req, res, next) => next(err)); // true
 * ```
 */
function hasErrorArity(
  middleware: ExpressMiddleware | ExpressErrorMiddleware,
): middleware is ExpressErrorMiddleware {
  return middleware.length >= 4;
}

/**
 * Wrap an Express middleware to work with the Cloudflare adapter.
 *
 * Normal (3-arg) middleware run on every pass; if they call `next(err)` the
 * error is forwarded down the chain (the chain locates the next 4-arg error
 * handler). 4-arg error-handling middleware are skipped on the normal path and
 * only run when an error reaches them, receiving the propagated error.
 * @param middleware - The Express middleware (3-arg) or error handler (4-arg).
 * @returns A wrapped function the adapter's middleware chain can invoke.
 */
export function wrapExpressMiddleware(
  middleware: ExpressMiddleware | ExpressErrorMiddleware,
): WrappedExpressMiddleware {
  const isErrorMiddleware = hasErrorArity(middleware);

  const wrapped = async (
    cfReq: CloudflareRequest,
    cfRes: CloudflareResponse,
    continueChain: (err?: unknown) => void,
    incomingErr?: unknown,
  ): Promise<void> => {
    const expressReq = createExpressRequest(cfReq);
    const expressRes = createExpressResponse(cfRes);

    return new Promise<void>((resolve) => {
      const expressNext: ExpressNextFunction = (err?: unknown) => {
        // Always forward (with or without an error) to the chain; the chain
        // decides whether a downstream error handler exists. resolve() here so
        // this wrapper's promise settles once control has passed on.
        continueChain(err);
        resolve();
      };

      const settleIfSent = (): void => {
        if (cfRes.sent) {
          resolve();
        }
      };
      const forwardFailure = (reason: unknown): void => {
        continueChain(reason);
        resolve();
      };

      // 4-arg error-handling middleware: only run when an error reached us.
      if (isErrorMiddleware) {
        if (incomingErr === undefined) {
          // Normal path: skip the error handler and advance the chain.
          continueChain();
          resolve();
          return;
        }
        try {
          const result = middleware(
            incomingErr,
            expressReq,
            expressRes,
            expressNext,
          );
          if (result instanceof Promise) {
            // The handler responded (or returned without calling next): settle
            // the wrapper so the chain can finish.
            result
              .then(settleIfSent)
              // A throw/reject from an error handler is itself an error in
              // flight: forward it down the chain (Express routes it to the
              // next error handler) instead of rejecting the wrapper.
              .catch(forwardFailure);
          } else if (cfRes.sent) {
            resolve();
          } else {
            // The response is still pending; the chain resumes once it is sent.
          }
        } catch (error) {
          forwardFailure(error);
        }
        return;
      }

      try {
        const result = middleware(expressReq, expressRes, expressNext);
        if (result instanceof Promise) {
          result
            .then(settleIfSent)
            // In real Express, a thrown/rejected error from a normal (3-arg)
            // middleware is equivalent to next(err): forward it so the chain
            // advances to the next downstream error handler, instead of
            // rejecting the wrapper (which would skip straight to the
            // catch-all 500).
            .catch(forwardFailure);
        } else if (cfRes.sent) {
          resolve();
        } else {
          // The response is still pending; the chain resumes once it is sent.
        }
      } catch (error) {
        forwardFailure(error);
      }
    });
  };

  // eslint-disable-next-line functional/immutable-data -- attaches the Express helper methods onto the wrapped middleware function
  return Object.assign(wrapped, {
    isExpressErrorMiddleware: isErrorMiddleware,
  });
}

/**
 * Minimal Express-like application object for middleware that registers itself
 * via `app.use()` (or the HTTP verb methods) rather than being passed inline.
 * Returned by {@link CloudflareAdapter.getExpressApp}.
 */
export interface ExpressLikeApp {
  /** Mount middleware globally or under a path prefix. */
  use: (...args: unknown[]) => void;
  /** Register a `GET` route. */
  get: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Register a `POST` route. */
  post: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Register a `PUT` route. */
  put: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Register a `DELETE` route. */
  delete: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Register a `PATCH` route. */
  patch: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Register an `OPTIONS` route. */
  options: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Register a `HEAD` route. */
  head: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Register a route for every supported HTTP verb. */
  all: (path: string, ...handlers: ExpressMiddleware[]) => void;
  /** Application-local variables some middleware read or write. */
  locals: Record<string, unknown>;
  /** Application settings store backing `set`/`get`/`enable`/`disable`. */
  settings: Record<string, unknown>;
  /** Set an application setting. */
  set: (key: string, value: unknown) => void;
  /** Enable a boolean setting. */
  enable: (key: string) => void;
  /** Disable a boolean setting. */
  disable: (key: string) => void;
  /** Whether a setting is enabled. */
  enabled: (key: string) => boolean;
  /** Whether a setting is disabled. */
  disabled: (key: string) => boolean;
}
