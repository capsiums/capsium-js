/**
 * In-memory writable overlay for the service worker reactor
 * (CC 62001 §05x-storage + m-writable-packages). Same op-log shape
 * as Ruby/Lua/reactor-node ({ op, item?, id? }) for cross-reactor
 * consistency. In-memory only — the SW may be killed by the browser
 * at any time; IndexedDB persistence is a follow-up (the op log
 * serializes/deserializes as JSON, so the storage adapter is a
 * drop-in once written).
 */
export type OpRecord =
  | { op: 'append'; item: Record<string, unknown> }
  | { op: 'replace'; id: string; item: Record<string, unknown> }
  | { op: 'delete'; id: string };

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

function applyOp(items: Array<Record<string, unknown>>, record: OpRecord): void {
  if (record.op === 'append') {
    items.push(record.item);
    return;
  }
  const index = findIndex(items, record.id);
  if (index < 0) return;
  if (record.op === 'replace') items[index] = record.item;
  else items.splice(index, 1);
}

export class WritableOverlay {
  private logs: Map<string, OpRecord[]> = new Map();

  items(name: string, base: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
    const log = this.logs.get(name) ?? [];
    const items = [...base];
    for (const record of log) applyOp(items, record);
    return items;
  }

  item(name: string, base: ReadonlyArray<Record<string, unknown>>, id: string): Record<string, unknown> | null {
    const items = this.items(name, base);
    const index = findIndex(items, id);
    return index >= 0 ? (items[index] ?? null) : null;
  }

  append(name: string, base: ReadonlyArray<Record<string, unknown>>, item: Record<string, unknown>): { id: string; error?: string } {
    const items = this.items(name, base);
    const explicit = itemId(item);
    if (explicit && findIndex(items, explicit) >= 0) {
      return { id: '', error: `item id ${explicit} already exists in ${name}` };
    }
    const log = this.logs.get(name) ?? [];
    log.push({ op: 'append', item });
    this.logs.set(name, log);
    return { id: explicit ?? String(items.length + 1) };
  }

  replace(name: string, base: ReadonlyArray<Record<string, unknown>>, id: string, item: Record<string, unknown>): { ok: boolean; error?: string } {
    const items = this.items(name, base);
    if (findIndex(items, id) < 0) return { ok: false, error: `no item ${id} in dataset ${name}` };
    const explicit = itemId(item);
    if (explicit && explicit !== id) return { ok: false, error: `body id ${explicit} does not match ${id}` };
    const log = this.logs.get(name) ?? [];
    log.push({ op: 'replace', id, item });
    this.logs.set(name, log);
    return { ok: true };
  }

  delete(name: string, base: ReadonlyArray<Record<string, unknown>>, id: string): { ok: boolean; error?: string } {
    const items = this.items(name, base);
    if (findIndex(items, id) < 0) return { ok: false, error: `no item ${id} in dataset ${name}` };
    const log = this.logs.get(name) ?? [];
    log.push({ op: 'delete', id });
    this.logs.set(name, log);
    return { ok: true };
  }

  hasMutations(name: string): boolean {
    return (this.logs.get(name)?.length ?? 0) > 0;
  }
}
