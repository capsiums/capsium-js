/**
 * The Node reactor request pipeline, pure and framework-free: pathname +
 * method in, response descriptor out. Semantics mirror the swsws fetch
 * handler and the Ruby reactor (ARCHITECTURE.md §4, §5a, §7):
 *
 * - Resource routes serve bytes through the §5a storage layers (top →
 *   bottom; tombstoned paths 404) with the manifest MIME type and a
 *   `Cache-Control` default that route-level `headers` override.
 * - §4a composite routes (`capsium://<guid>/<path>`) serve from the
 *   installed dependency; only `exported` resources are visible.
 * - Route inheritance processing: `responseRewrite` (body/headers override)
 *   and `responseHeaders` (merged over the served headers) are honored at
 *   serve time.
 * - Dataset routes serve the dataset source as JSON (SQLite datasets are
 *   out of scope → 501, as in the minimal browser reactor).
 * - Handler routes are not executed by this reactor → 501.
 * - Only GET/HEAD are served; anything else is 405 with `Allow`.
 * - Unknown paths within the package get a JSON 404.
 */
import {
  datasetSourceResponse,
  isDependencyResourceRef,
  isSchemaFileDataset,
  matchIntrospection,
  mimeTypeForPath,
  parseDependencyResourceRef,
  resolveDependencyResource,
  resolveLayeredPath,
  RouteResolver,
  FALLBACK_MIME_TYPE,
  type DatasetRoute,
  type ResourceRoute,
} from '@capsium/core';
import { introspectionReport } from './introspection.js';
import { Overlay } from './overlay.js';
import type { LoadedPackage } from './loader.js';

/** A fully-computed response (header names are lowercase). */
export interface ReactorResponse {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: Uint8Array;
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
const DATA_API_PREFIX = '/api/v1/data/';
const encoder = new TextEncoder();

function json(status: number, value: unknown): ReactorResponse {
  return {
    status,
    headers: new Map([['content-type', 'application/json']]),
    body: encoder.encode(JSON.stringify(value)),
  };
}

function jsonError(status: number, message: string): ReactorResponse {
  return json(status, { error: message });
}

function parseJsonBody(body: Uint8Array): { value: Record<string, unknown> | null; error?: string } {
  try {
    const text = new TextDecoder().decode(body);
    const parsed = JSON.parse(text);
    if (parsed === null) return { value: null, error: 'request body must not be null' };
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: null, error: 'request body must be a JSON object' };
    }
    return { value: parsed as Record<string, unknown> };
  } catch {
    return { value: null, error: 'invalid JSON body' };
  }
}

/** Parsed inner path for /api/v1/data/<dataset>[/<id>]. */
function parseDataApiPath(pathname: string): { dataset: string; id: string | null } | null {
  if (!pathname.startsWith(DATA_API_PREFIX)) return null;
  const tail = pathname.slice(DATA_API_PREFIX.length);
  if (tail.length === 0) return null;
  const slash = tail.indexOf('/');
  if (slash < 0) return { dataset: tail, id: null };
  const dataset = tail.slice(0, slash);
  const id = tail.slice(slash + 1);
  if (id.length === 0 || id.includes('/')) return { dataset, id: null };
  return { dataset, id };
}

function methodNotAllowed(method: string, pathname: string, allowed: readonly string[]): ReactorResponse {
  const response = jsonError(405, `method ${method} not allowed for ${pathname}`);
  return {
    ...response,
    headers: new Map([...response.headers, ['allow', allowed.join(', ')]]),
  };
}

/** Case-insensitive header accumulator (HTTP header names fold to lowercase). */
class HeaderBag {
  private readonly values = new Map<string, string>();

  constructor(entries?: Readonly<Record<string, string>>) {
    for (const [name, value] of Object.entries(entries ?? {})) {
      this.set(name, value);
    }
  }

  set(name: string, value: string): void {
    this.values.set(name.toLowerCase(), value);
  }

  toMap(): ReadonlyMap<string, string> {
    return this.values;
  }
}

export class ServingPipeline {
  private readonly resolver: RouteResolver;
  private readonly overlay: Overlay | null;

  constructor(
    private readonly loaded: LoadedPackage,
    private readonly cacheControl: string,
    overlay?: Overlay | null,
  ) {
    this.resolver = new RouteResolver(loaded.model.routes);
    this.overlay = overlay ?? null;
  }

  /** Compute the response for one request (method already uppercased). */
  serve(pathname: string, method: string, body?: Uint8Array): ReactorResponse {
    const endpoint = matchIntrospection(pathname);
    if (endpoint !== null) {
      if (!READ_METHODS.has(method)) {
        return methodNotAllowed(method, pathname, [...READ_METHODS]);
      }
      return json(200, introspectionReport(endpoint, this.loaded));
    }

    // Writable data API: /api/v1/data/<dataset>[/<id>]
    if (this.overlay && pathname.startsWith(DATA_API_PREFIX)) {
      const parsed = parseDataApiPath(pathname);
      if (parsed) {
        return this.serveDataApi(parsed.dataset, parsed.id, pathname, method, body);
      }
    }

    const resolution = this.resolver.resolve(pathname, method);
    switch (resolution.kind) {
      case 'resource':
        if (!READ_METHODS.has(method)) {
          return methodNotAllowed(method, pathname, [...READ_METHODS]);
        }
        return this.serveResourceRoute(resolution.route);
      case 'dataset':
        if (!READ_METHODS.has(method)) {
          return methodNotAllowed(method, pathname, [...READ_METHODS]);
        }
        return this.serveDatasetRoute(resolution.route);
      case 'handler':
        // §4: handler routes are out of scope for this reactor (the package
        // model carries them; execution is a JS-reactor follow-up).
        return jsonError(
          501,
          `handler route not executable by this reactor: ${resolution.route.handler}`,
        );
      case 'method-not-allowed':
        return methodNotAllowed(method, pathname, resolution.allowed);
      case 'not-found':
        return jsonError(404, `no route for ${pathname}`);
    }
  }

  /** Serve a resource route (local, through the §5a layers, or §4a dependency). */
  private serveResourceRoute(route: ResourceRoute): ReactorResponse {
    const { model } = this.loaded;

    if (isDependencyResourceRef(route.resource)) {
      const ref = parseDependencyResourceRef(
        route.resource,
        Object.keys(model.metadata.dependencies ?? {}),
      );
      const dependency = ref === null ? undefined : this.loaded.dependencies.get(ref.guid);
      if (ref === null || dependency === undefined) {
        return jsonError(404, `dependency not installed for reference: ${route.resource}`);
      }
      const resolved = resolveDependencyResource(dependency.model, ref.path);
      if (resolved.kind === 'private') {
        // §4a: referencing a private resource of a dependency is an error.
        return jsonError(404, `dependency resource is private: ${route.resource}`);
      }
      if (resolved.kind === 'not-found') {
        return jsonError(404, `dependency resource missing: ${route.resource}`);
      }
      const bytes = dependency.model.files.get(resolved.path);
      if (bytes === undefined) {
        return jsonError(404, `dependency resource missing: ${route.resource}`);
      }
      const headers = this.baseHeaders(
        route,
        resolved.type ?? mimeTypeForPath(resolved.path) ?? FALLBACK_MIME_TYPE,
      );
      return this.respond(bytes, headers, route);
    }

    const layered = resolveLayeredPath(model.files, model.storage, route.resource);
    if (layered.kind === 'tombstoned') {
      return jsonError(404, `resource deleted: ${route.resource}`);
    }
    if (layered.kind === 'found') {
      const bytes = model.files.get(layered.path);
      if (bytes !== undefined) {
        const manifestResource = model.manifest.resources[route.resource];
        const headers = this.baseHeaders(
          route,
          manifestResource?.type ?? mimeTypeForPath(route.resource) ?? FALLBACK_MIME_TYPE,
        );
        return this.respond(bytes, headers, route);
      }
    }
    // §4a fallthrough: the own layers missed — dependency content acts as
    // lower read-only layers (exported resources only).
    return this.serveDependencyFallthrough(route);
  }

  /**
   * §4a: a plain content path that missed every own layer resolves against
   * the installed dependencies in declaration order (dependent viewpoint:
   * exported visibility only). 404 when no dependency provides it.
   */
  private serveDependencyFallthrough(route: ResourceRoute): ReactorResponse {
    for (const dependency of this.loaded.dependencies.values()) {
      const resolved = resolveDependencyResource(dependency.model, route.resource);
      if (resolved.kind !== 'found') {
        continue;
      }
      const bytes = dependency.model.files.get(resolved.path);
      if (bytes === undefined) {
        continue;
      }
      const headers = this.baseHeaders(
        route,
        resolved.type ?? mimeTypeForPath(resolved.path) ?? FALLBACK_MIME_TYPE,
      );
      return this.respond(bytes, headers, route);
    }
    return jsonError(404, `resource missing from package: ${route.resource}`);
  }

  /** Serve a dataset route: the schema-file source as a JSON response. */
  private serveDatasetRoute(route: DatasetRoute): ReactorResponse {
    const { model } = this.loaded;
    const dataset = model.storage?.storage.dataSets[route.dataset];
    if (dataset === undefined) {
      return jsonError(404, `unknown dataset: ${route.dataset}`);
    }
    if (!isSchemaFileDataset(dataset)) {
      return jsonError(501, `dataset kind not served by this reactor: ${route.dataset}`);
    }
    const layered = resolveLayeredPath(model.files, model.storage, dataset.source);
    if (layered.kind === 'tombstoned') {
      return jsonError(404, `dataset source deleted: ${dataset.source}`);
    }
    const bytes = layered.kind === 'found' ? model.files.get(layered.path) : undefined;
    if (bytes === undefined) {
      return jsonError(404, `dataset source missing from package: ${dataset.source}`);
    }
    const served = datasetSourceResponse(dataset.source, bytes);
    return {
      status: 200,
      headers: new Map([
        ['content-type', served.contentType],
        ['content-length', String(served.body.length)],
      ]),
      body: served.body,
    };
  }

  /**
   * Writable data API: /api/v1/data/<dataset>[/<id>]. Handles GET
   * (collection + item), POST (append), PUT (replace), DELETE through
   * the mount's Overlay. Returns a JSON response or a 403 when the
   * package is read-only (metadata.readOnly).
   */
  private serveDataApi(
    dataset: string,
    id: string | null,
    pathname: string,
    method: string,
    body?: Uint8Array,
  ): ReactorResponse {
    if (!this.overlay) {
      return jsonError(501, 'writable overlay not configured');
    }
    if (this.loaded.model.metadata?.readOnly === true) {
      return jsonError(403, `package is read-only`);
    }

    const { model } = this.loaded;
    const dsConfig = model.storage?.storage.dataSets[dataset];
    if (!dsConfig || !isSchemaFileDataset(dsConfig)) {
      return jsonError(404, `unknown dataset: ${dataset}`);
    }
    const layered = resolveLayeredPath(model.files, model.storage, dsConfig.source);
    const bytes = layered.kind === 'found' ? model.files.get(layered.path) : undefined;
    if (!bytes) {
      return jsonError(404, `dataset source missing: ${dsConfig.source}`);
    }
    const base = JSON.parse(new TextDecoder().decode(bytes)) as Array<Record<string, unknown>>;

    // Collection operations: GET, POST.
    if (id === null) {
      if (method === 'GET' || method === 'HEAD') {
        const items = this.overlay.items(dataset, base);
        return json(200, items);
      }
      if (method === 'POST') {
        const parsed = parseJsonBody(body ?? new Uint8Array());
        if (!parsed.value) return jsonError(400, parsed.error ?? 'invalid body');
        const result = this.overlay.append(dataset, base, parsed.value);
        if (result.error) return jsonError(409, result.error);
        const headers = new Map([
          ['content-type', 'application/json'],
          ['location', `${pathname}/${result.id}`],
        ]);
        return { status: 201, headers, body: encoder.encode(JSON.stringify(parsed.value)) };
      }
      return methodNotAllowed(method, pathname, ['GET', 'POST']);
    }

    // Item operations: GET, PUT, DELETE.
    if (method === 'GET' || method === 'HEAD') {
      const item = this.overlay.item(dataset, base, id);
      if (!item) return jsonError(404, `no item ${id} in dataset ${dataset}`);
      return json(200, item);
    }
    if (method === 'PUT') {
      const parsed = parseJsonBody(body ?? new Uint8Array());
      if (!parsed.value) return jsonError(400, parsed.error ?? 'invalid body');
      const result = this.overlay.replace(dataset, base, id, parsed.value);
      if (!result.ok) {
        const status = result.error?.includes('does not match') ? 409 : 404;
        return jsonError(status, result.error!);
      }
      return json(200, parsed.value);
    }
    if (method === 'DELETE') {
      const result = this.overlay.delete(dataset, base, id);
      if (!result.ok) return jsonError(404, result.error!);
      return { status: 204, headers: new Map(), body: new Uint8Array() };
    }
    return methodNotAllowed(method, pathname, ['GET', 'PUT', 'DELETE']);
  }

  /**
   * Route headers or the `Cache-Control` default (route-level `headers`
   * replace the default wholesale, per the Ruby reactor); Content-Type is
   * then set from the manifest/detection, winning over declared headers.
   */
  private baseHeaders(route: ResourceRoute, contentType: string): HeaderBag {
    const headers = new HeaderBag(route.headers ?? { 'Cache-Control': this.cacheControl });
    headers.set('Content-Type', contentType);
    return headers;
  }

  /**
   * Apply §4a route inheritance processing — `responseRewrite` overrides
   * body/headers, then `responseHeaders` merge over the result (mirroring
   * the Ruby reactor's inherited_processing) — and attach the final
   * Content-Length.
   */
  private respond(bytes: Uint8Array, headers: HeaderBag, route: ResourceRoute): ReactorResponse {
    for (const [name, value] of Object.entries(route.responseRewrite?.headers ?? {})) {
      headers.set(name, value);
    }
    for (const [name, value] of Object.entries(route.responseHeaders ?? {})) {
      headers.set(name, value);
    }
    const body = route.responseRewrite?.body !== undefined
      ? encoder.encode(route.responseRewrite.body)
      : bytes;
    headers.set('Content-Length', String(body.length));
    return { status: 200, headers: headers.toMap(), body };
  }
}
