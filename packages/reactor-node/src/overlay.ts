/**
 * Writable overlay for the Node reactor (CC 62001 §05x-storage +
 * m-writable-packages). Mirrors the Ruby reactor's Overlay shape: an
 * append-only JSON operation log per dataset, replayed over the base
 * collection on every read. The base .cap on disk never changes;
 * writes go to the workdir.
 *
 * Synchronous FS APIs to keep the reactor's `serve()` synchronous
 * (the existing pipeline doesn't await). High-throughput serving
 * lives in the SW + CF reactors; this is the reference Node impl.
 *
 * The op log shape matches Ruby + Lua verbatim ({ op, item?, id? }) so
 * the on-disk format is cross-reactor consistent — a .cap writable by
 * one reactor's overlay is consumable by another's.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type OpRecord =
  | { op: 'append'; item: Record<string, unknown> }
  | { op: 'replace'; id: string; item: Record<string, unknown> }
  | { op: 'delete'; id: string };

export type ItemId = string;

const SAFE_NAME = /^[\w.-]+$/;

function itemId(item: Record<string, unknown>): string | null {
  const id = item.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

function findIndex(items: ReadonlyArray<Record<string, unknown>>, id: string): number {
  const explicit = items.findIndex((item) => itemId(item as Record<string, unknown>) === id);
  if (explicit >= 0) return explicit;
  if (!/^\d+$/.test(id)) return -1;
  const positional = Number(id) - 1;
  if (positional < 0 || positional >= items.length) return -1;
  const item = items[positional] as Record<string, unknown>;
  return itemId(item) === null ? positional : -1;
}

function applyOp(items: Array<Record<string, unknown>>, record: OpRecord): typeof items {
  if (record.op === 'append') {
    items.push(record.item);
    return items;
  }
  const index = findIndex(items, record.id);
  if (index < 0) return items;
  if (record.op === 'replace') items[index] = record.item;
  else items.splice(index, 1);
  return items;
}

export class Overlay {
  readonly root: string;
  readonly dataRoot: string;
  readonly packageName: string;
  private cache: Map<string, OpRecord[]> = new Map();

  constructor(workdir: string, packageName: string) {
    this.root = join(workdir, 'overlays', packageName);
    this.dataRoot = join(this.root, 'data');
    this.packageName = packageName;
  }

  ensure(): void {
    mkdirSync(this.dataRoot, { recursive: true });
  }

  private opsPath(name: string): string {
    if (!SAFE_NAME.test(name)) {
      throw new Error(`unsafe dataset name for the overlay: ${name}`);
    }
    return join(this.dataRoot, `${name}.json`);
  }

  private ops(name: string): OpRecord[] {
    const cached = this.cache.get(name);
    if (cached) return cached;
    const path = this.opsPath(name);
    let log: OpRecord[] = [];
    if (existsSync(path)) {
      try {
        log = JSON.parse(readFileSync(path, 'utf8')) as OpRecord[];
      } catch {
        log = [];
      }
    }
    this.cache.set(name, log);
    return log;
  }

  private record(name: string, op: OpRecord): void {
    const log = this.ops(name);
    log.push(op);
    const path = this.opsPath(name);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(log));
    renameSync(tmp, path);
  }

  items(name: string, base: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
    const log = this.ops(name);
    const items = [...base];
    for (const record of log) applyOp(items, record);
    return items;
  }

  item(name: string, base: ReadonlyArray<Record<string, unknown>>, id: string): Record<string, unknown> | null {
    const items = this.items(name, base);
    const index = findIndex(items, id);
    return index >= 0 ? (items[index] ?? null) : null;
  }

  append(name: string, base: ReadonlyArray<Record<string, unknown>>, item: Record<string, unknown>): { id: ItemId; error?: string } {
    const items = this.items(name, base);
    const explicit = itemId(item);
    if (explicit && findIndex(items, explicit) >= 0) {
      return { id: '', error: `item id ${explicit} already exists in ${name}` };
    }
    this.record(name, { op: 'append', item });
    return { id: explicit ?? String(items.length + 1) };
  }

  replace(name: string, base: ReadonlyArray<Record<string, unknown>>, id: string, item: Record<string, unknown>): { ok: boolean; error?: string } {
    const items = this.items(name, base);
    if (findIndex(items, id) < 0) {
      return { ok: false, error: `no item ${id} in dataset ${name}` };
    }
    const explicit = itemId(item);
    if (explicit && explicit !== id) {
      return { ok: false, error: `body id ${explicit} does not match ${id}` };
    }
    this.record(name, { op: 'replace', id, item });
    return { ok: true };
  }

  delete(name: string, base: ReadonlyArray<Record<string, unknown>>, id: string): { ok: boolean; error?: string } {
    const items = this.items(name, base);
    if (findIndex(items, id) < 0) {
      return { ok: false, error: `no item ${id} in dataset ${name}` };
    }
    this.record(name, { op: 'delete', id });
    return { ok: true };
  }
}
