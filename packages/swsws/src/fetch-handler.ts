/**
 * The reactor request pipeline, factored pure-ish for unit tests: given a
 * Request and a package store, produce a Response per routes.json and the
 * §7 introspection API.
 *
 * JS handler routes (§4a: `{path, method, handler}`) execute as ES modules
 * via HandlerExecutor; non-JS handlers (e.g. `.lua`) are answered 501 —
 * this reactor executes JavaScript only.
 *
 * Composite packages (§4a): resource routes whose `resource` (or handler
 * routes whose `handler`) is a `capsium://<guid>/<path>` reference are
 * served from the installed dependency — only `exported` resources are
 * visible (referencing a dependency's `private` resource is rejected).
 * Route inheritance attributes are honored at serve time: `remap`
 * (resolution), `responseRewrite` (body/headers override), additive
 * `responseHeaders` and `requestHeaders` (handler forwarding).
 */
import {
  isDependencyResourceRef,
  isJavaScriptHandlerPath,
  isSchemaFileDataset,
  mimeTypeForPath,
  parseDependencyResourceRef,
  resolveDependencyResource,
  resolveLayeredPath,
  FALLBACK_MIME_TYPE,
  type CapsiumPackage,
  type ContentHashesResponse,
  type ContentValidityResponse,
  type HandlerRoute,
  type IntrospectMetadataResponse,
  type IntrospectRoutesResponse,
  type ResourceRoute,
} from '@capsium/core';
import { matchIntrospection, RouteResolver, type IntrospectionEndpoint } from './resolver.js';
import { HandlerExecutor, type SourceImporter } from './handler-executor.js';
import { jsonResponse, textResponse } from './responses.js';
import { stripScopePrefix } from './scope.js';
import { WritableOverlay } from './writable-overlay.js';
import {
  Authenticator,
  type AuthPrincipal,
  type DeployAuthConfig,
} from './auth/authenticator.js';
import type { InstalledPackage, PackageStoreView } from './package-store.js';

/** Options for request handling (mainly test seams). */
export interface HandleRequestOptions {
  /**
   * Module loader override for handler execution (mock in tests). Applies
   * only the first time an executor is created for a given installed
   * package model.
   */
  readonly importSource?: SourceImporter;
  /** Deploy-time secrets (session cookie signing) — never from the package. */
  readonly deployConfig?: DeployAuthConfig;
  /** Fetch override for the OAuth2 token exchange (mock in tests). */
  readonly fetchFn?: typeof fetch;
  /** Session cookie lifetime, seconds. */
  readonly sessionTtlSeconds?: number;
  /** Clock override (tests). */
  readonly now?: () => number;
  /**
   * Registration scope pathname for non-root mounting (e.g.
   * '/playground/~serve/'): package routes resolve relative to the prefix,
   * requests outside it are not served, and absolute redirects the reactor
   * emits (OAuth2) point back inside it. Default '/' (root scope).
   */
  readonly scopePrefix?: string;
}

/** One executor per installed package model (module cache follows the package). */
const executors = new WeakMap<CapsiumPackage, HandlerExecutor>();

function executorFor(model: CapsiumPackage, importSource?: SourceImporter): HandlerExecutor {
  let executor = executors.get(model);
  if (executor === undefined) {
    executor = new HandlerExecutor(importSource);
    executors.set(model, executor);
  }
  return executor;
}

/** One authenticator per installed package model (holds PKCE pending state). */
const authenticators = new WeakMap<CapsiumPackage, Authenticator>();

function authenticatorFor(
  model: CapsiumPackage,
  options: HandleRequestOptions,
): Authenticator {
  let authenticator = authenticators.get(model);
  if (authenticator === undefined) {
    if (model.authentication === undefined) {
      throw new RangeError('no authentication.json in package');
    }
    authenticator = new Authenticator(model.authentication, model.files, {
      ...(options.deployConfig !== undefined ? { deployConfig: options.deployConfig } : {}),
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options.sessionTtlSeconds !== undefined
        ? { sessionTtlSeconds: options.sessionTtlSeconds }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.scopePrefix !== undefined ? { scopePrefix: options.scopePrefix } : {}),
    });
    authenticators.set(model, authenticator);
  }
  return authenticator;
}

function describeIssues(installed: InstalledPackage): string | undefined {
  if (installed.validity.valid) {
    return undefined;
  }
  return installed.validity.issues
    .map((issue) => ('path' in issue ? `${issue.kind}: ${issue.path}` : issue.kind))
    .join('; ');
}

function introspectionResponse(
  endpoint: IntrospectionEndpoint,
  installed: InstalledPackage | undefined,
): Response {
  switch (endpoint) {
    case 'metadata': {
      const body: IntrospectMetadataResponse = {
        packages:
          installed === undefined
            ? []
            : [
                {
                  name: installed.model.metadata.name,
                  version: installed.model.metadata.version,
                  description: installed.model.metadata.description,
                  ...(installed.model.metadata.author !== undefined
                    ? { author: installed.model.metadata.author }
                    : {}),
                },
              ],
      };
      return jsonResponse(body);
    }
    case 'routes': {
      const body: IntrospectRoutesResponse = {
        routes:
          installed === undefined
            ? []
            : [
                {
                  package: installed.model.metadata.name,
                  routes: installed.model.routes.routes.map((route) => ({
                    method: 'handler' in route ? route.method : 'GET',
                    path: route.path,
                  })),
                },
              ],
      };
      return jsonResponse(body);
    }
    case 'contentHashes': {
      const body: ContentHashesResponse = {
        contentHashes:
          installed === undefined
            ? []
            : [{ package: installed.model.metadata.name, hash: installed.contentHash }],
      };
      return jsonResponse(body);
    }
    case 'contentValidity': {
      const reason = installed === undefined ? undefined : describeIssues(installed);
      const body: ContentValidityResponse = {
        contentValidity:
          installed === undefined
            ? []
            : [
                {
                  package: installed.model.metadata.name,
                  valid: installed.validity.valid,
                  lastChecked: installed.validity.checkedAt,
                  ...(reason !== undefined ? { reason } : {}),
                },
              ],
      };
      return jsonResponse(body);
    }
  }
}

/**
 * Apply §4a route inheritance processing to a response:
 * `responseRewrite.headers` override and `responseRewrite.body` replaces
 * the body, then `responseHeaders` merge over the result (mirroring the
 * Ruby reactor's inherited_processing).
 */
function applyResponseProcessing(
  response: Response,
  route: ResourceRoute | HandlerRoute,
): Response {
  const { responseRewrite, responseHeaders } = route;
  if (responseRewrite === undefined && responseHeaders === undefined) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(responseRewrite?.headers ?? {})) {
    headers.set(name, value);
  }
  for (const [name, value] of Object.entries(responseHeaders ?? {})) {
    headers.set(name, value);
  }
  const body = responseRewrite?.body ?? response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function dependencyGuids(installed: InstalledPackage): string[] {
  return Object.keys(installed.model.metadata.dependencies ?? {});
}

/** Serve a resource route (local or a §4a `capsium://` dependency reference). */
function serveResourceRoute(installed: InstalledPackage, route: ResourceRoute): Response {
  const { model } = installed;

  if (isDependencyResourceRef(route.resource)) {
    const ref = parseDependencyResourceRef(route.resource, dependencyGuids(installed));
    const dependency = ref === null ? undefined : installed.dependencies.get(ref.guid);
    if (ref === null || dependency === undefined) {
      return textResponse(`dependency not installed for reference: ${route.resource}`, 404);
    }
    const resolved = resolveDependencyResource(dependency.model, ref.path);
    if (resolved.kind === 'private') {
      // §4a: referencing a private resource of a dependency is an error.
      return textResponse(`dependency resource is private: ${route.resource}`, 404);
    }
    if (resolved.kind === 'not-found') {
      return textResponse(`dependency resource missing: ${route.resource}`, 404);
    }
    const bytes = dependency.model.files.get(resolved.path);
    if (bytes === undefined) {
      return textResponse(`dependency resource missing: ${route.resource}`, 404);
    }
    const headers = new Headers(route.headers);
    headers.set(
      'Content-Type',
      resolved.type ?? mimeTypeForPath(resolved.path) ?? FALLBACK_MIME_TYPE,
    );
    return applyResponseProcessing(new Response(bytes as BodyInit, { status: 200, headers }), route);
  }

  // §5a: resolve through the storage layers (top → bottom, tombstones 404).
  const layered = resolveLayeredPath(model.files, model.storage, route.resource);
  if (layered.kind === 'tombstoned') {
    return textResponse(`resource deleted: ${route.resource}`, 404);
  }
  if (layered.kind === 'not-found') {
    return textResponse(`resource missing from package: ${route.resource}`, 404);
  }
  const bytes = model.files.get(layered.path);
  if (bytes === undefined) {
    return textResponse(`resource missing from package: ${route.resource}`, 404);
  }
  const manifestResource = model.manifest.resources[route.resource];
  const headers = new Headers(route.headers);
  headers.set(
    'Content-Type',
    manifestResource?.type ?? mimeTypeForPath(route.resource) ?? FALLBACK_MIME_TYPE,
  );
  return applyResponseProcessing(new Response(bytes as BodyInit, { status: 200, headers }), route);
}

/** Execute a handler route (local or a §4a `capsium://` dependency reference). */
async function serveHandlerRoute(
  installed: InstalledPackage,
  route: HandlerRoute,
  request: Request,
  options: HandleRequestOptions,
): Promise<Response> {
  let files = installed.model.files;
  let executorModel = installed.model;
  let handlerPath = route.handler;

  if (isDependencyResourceRef(route.handler)) {
    const ref = parseDependencyResourceRef(route.handler, dependencyGuids(installed));
    const dependency = ref === null ? undefined : installed.dependencies.get(ref.guid);
    if (ref === null || dependency === undefined) {
      return textResponse(`dependency not installed for reference: ${route.handler}`, 404);
    }
    const resolved = resolveDependencyResource(dependency.model, ref.path);
    if (resolved.kind === 'private') {
      return textResponse(`dependency resource is private: ${route.handler}`, 404);
    }
    if (resolved.kind === 'not-found') {
      return textResponse(`handler module missing from dependency: ${route.handler}`, 404);
    }
    files = dependency.model.files;
    executorModel = dependency.model;
    handlerPath = resolved.path;
  }

  if (!isJavaScriptHandlerPath(handlerPath)) {
    // §4a: JS handlers execute ONLY in JS-capable reactors; this
    // reactor cannot execute non-JS (e.g. Lua) handlers.
    return textResponse(`handler kind not executable by this reactor: ${route.handler}`, 501);
  }

  // §4a requestHeaders: supplant request headers before forwarding.
  let forwarded = request;
  if (route.requestHeaders !== undefined) {
    const headers = new Headers(request.headers);
    for (const [name, value] of Object.entries(route.requestHeaders)) {
      headers.set(name, value);
    }
    forwarded = new Request(request, { headers });
  }

  const response = await executorFor(executorModel, options.importSource).execute(
    { ...route, handler: handlerPath },
    forwarded,
    files,
  );
  return applyResponseProcessing(response, route);
}

// --- Writable data API helpers ---

// Singleton overlay for the SW's lifetime. In-memory only; the SW
// may be killed by the browser. IndexedDB persistence is a follow-up.
let _overlay: WritableOverlay | null = null;

function getWritableOverlay(): WritableOverlay {
  if (_overlay === null) _overlay = new WritableOverlay();
  return _overlay;
}

const DATA_API_PREFIX = '/api/v1/data/';

function parseDataApiItem(pathname: string, dataset: string): string | null {
  const prefix = `${DATA_API_PREFIX}${dataset}/`;
  if (!pathname.startsWith(prefix)) return null;
  const id = pathname.slice(prefix.length);
  return id.length > 0 && !id.includes('/') ? id : null;
}

async function serveWritableDataset(
  dataset: string,
  pathname: string,
  request: Request,
  baseBytes: Uint8Array,
): Promise<Response> {
  const overlay = getWritableOverlay();
  const base = JSON.parse(new TextDecoder().decode(baseBytes)) as Array<Record<string, unknown>>;
  const itemId = parseDataApiItem(pathname, dataset);
  const method = request.method;

  if (method === 'POST' && itemId === null) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return textResponse('invalid JSON body', 400);
    }
    const result = overlay.append(dataset, base, body as Record<string, unknown>);
    if (result.error) return textResponse(result.error, 409);
    return jsonResponse({ ...body, id: result.id }, 201, {
      Location: `${pathname}/${result.id}`,
    });
  }

  if (method === 'PUT' && itemId !== null) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return textResponse('invalid JSON body', 400);
    }
    const result = overlay.replace(dataset, base, itemId, body as Record<string, unknown>);
    if (!result.ok) {
      return textResponse(result.error!, result.error?.includes('does not match') ? 409 : 404);
    }
    return jsonResponse(body, 200);
  }

  if (method === 'DELETE' && itemId !== null) {
    const result = overlay.delete(dataset, base, itemId);
    if (!result.ok) return textResponse(result.error!, 404);
    return new Response(null, { status: 204 });
  }

  if (method === 'GET' && itemId !== null) {
    const item = overlay.item(dataset, base, itemId);
    if (!item) return textResponse(`no item ${itemId} in dataset ${dataset}`, 404);
    return jsonResponse(item, 200);
  }

  return textResponse(`method ${method} not allowed for this dataset path`, 405);
}

/** Handle one reactor request (fetch event) against the installed package. */
export async function handleRequest(
  request: Request,
  store: PackageStoreView,
  options: HandleRequestOptions = {},
): Promise<Response> {
  const rawPathname = new URL(request.url).pathname;
  const pathname = stripScopePrefix(rawPathname, options.scopePrefix ?? '/');
  if (pathname === null) {
    // Outside the registration scope — not this reactor's to serve.
    return textResponse(`no route for ${rawPathname}`, 404);
  }

  const endpoint = matchIntrospection(pathname);
  if (endpoint !== null) {
    return introspectionResponse(endpoint, store.current);
  }

  const installed = store.current;
  if (installed === undefined) {
    return textResponse('no Capsium package installed', 404);
  }

  // §4b: authentication gate (package routes; introspection stays open).
  let principal: AuthPrincipal | undefined;
  if (installed.model.authentication !== undefined) {
    const authenticator = authenticatorFor(installed.model, options);
    if (authenticator.isOAuth2Callback(pathname)) {
      return await authenticator.handleCallback(request);
    }
    const outcome = await authenticator.gate(request);
    if (outcome.response !== undefined) {
      return outcome.response;
    }
    principal = outcome.principal;
  }

  const resolution = new RouteResolver(installed.model.routes).resolve(pathname, request.method);
  const { files, storage } = installed.model;
  switch (resolution.kind) {
    case 'resource':
      return serveResourceRoute(installed, resolution.route);
    case 'dataset': {
      // §4b: route-level accessControl, enforced after authentication.
      const accessControl = resolution.route.accessControl;
      if (accessControl?.authenticationRequired === true && principal === undefined) {
        return textResponse('authentication required', 401);
      }
      if (
        accessControl?.roles !== undefined &&
        accessControl.roles.length > 0 &&
        !accessControl.roles.some((role) => principal?.roles.includes(role))
      ) {
        return textResponse('forbidden: insufficient role', 403);
      }
      const dataset = storage?.storage.dataSets[resolution.route.dataset];
      if (dataset === undefined) {
        return textResponse(`unknown dataset: ${resolution.route.dataset}`, 404);
      }
      if (!isSchemaFileDataset(dataset)) {
        // SQLite querying is out of scope for the minimal browser reactor.
        return textResponse(`dataset kind not served by this reactor: ${resolution.route.dataset}`, 501);
      }
      const layered = resolveLayeredPath(files, storage, dataset.source);
      if (layered.kind === 'tombstoned') {
        return textResponse(`dataset source deleted: ${dataset.source}`, 404);
      }
      const bytes = layered.kind === 'found' ? files.get(layered.path) : undefined;
      if (bytes === undefined) {
        return textResponse(`dataset source missing from package: ${dataset.source}`, 404);
      }

      // Writable data API: POST/PUT/DELETE on dataset routes go
      // through the in-memory overlay. The overlay's op log matches
      // Ruby/Lua/reactor-node shape; persistence is a follow-up.
      const writeMethod = ['POST', 'PUT', 'DELETE'].includes(request.method);
      if (writeMethod && installed.model.metadata?.readOnly !== true) {
        return serveWritableDataset(
          resolution.route.dataset,
          pathname,
          request,
          bytes as Uint8Array,
        );
      }

      // GET: serve from overlay (if mutations recorded) or base.
      const overlay = getWritableOverlay();
      const datasetName = resolution.route.dataset;
      if (overlay.hasMutations(datasetName)) {
        const base = JSON.parse(new TextDecoder().decode(bytes as Uint8Array)) as Array<Record<string, unknown>>;
        const items = overlay.items(datasetName, base);
        return new Response(JSON.stringify(items), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(bytes as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': mimeTypeForPath(dataset.source) ?? 'application/json',
        },
      });
    }
    case 'handler':
      return await serveHandlerRoute(installed, resolution.route, request, options);
    case 'method-not-allowed':
      return textResponse(`method ${request.method} not allowed for ${pathname}`, 405, {
        Allow: resolution.allowed.join(', '),
      });
    case 'not-found':
      return textResponse(`no route for ${pathname}`, 404);
  }
}
