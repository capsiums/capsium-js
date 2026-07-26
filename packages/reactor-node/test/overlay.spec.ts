import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Overlay } from '../src/overlay.js';

describe('Overlay', () => {
  let workdir: string;

  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), 'capsium-overlay-test-'));
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  const base = [
    { id: '1', title: 'First' },
    { id: '2', title: 'Second' },
  ];

  describe('items (read)', () => {
    it('replays base when no mutations', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      expect(o.items('notes', base)).toEqual(base);
    });
  });

  describe('append', () => {
    it('assigns the explicit id', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const r = o.append('notes', base, { id: 'x', title: 'X' });
      expect(r.id).toBe('x');
      expect(o.items('notes', base)).toHaveLength(3);
    });

    it('assigns a positional id when no explicit id', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const r = o.append('notes', base, { title: 'Y' });
      expect(r.id).toBe('3');
    });

    it('rejects a duplicate explicit id', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const r = o.append('notes', base, { id: '1', title: 'Dupe' });
      expect(r.error).toBeTruthy();
    });
  });

  describe('replace', () => {
    it('replaces an existing item', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const r = o.replace('notes', base, '1', { id: '1', title: 'Updated' });
      expect(r.ok).toBe(true);
      expect(o.items('notes', base)[0].title).toBe('Updated');
    });

    it('rejects a body id that does not match the path id', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const r = o.replace('notes', base, '1', { id: '2', title: 'Swap' });
      expect(r.ok).toBe(false);
    });
  });

  describe('delete', () => {
    it('deletes an existing item', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const r = o.delete('notes', base, '1');
      expect(r.ok).toBe(true);
      expect(o.items('notes', base)).toHaveLength(1);
    });

    it('rejects delete on unknown id', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const r = o.delete('notes', base, '999');
      expect(r.ok).toBe(false);
    });
  });

  describe('persistence', () => {
    it('survives a new Overlay instance on the same workdir', () => {
      const o1 = new Overlay(workdir, 'pkg');
      o1.ensure();
      o1.append('notes', base, { id: 'persisted', title: 'P' });

      const o2 = new Overlay(workdir, 'pkg');
      const items = o2.items('notes', base);
      expect(items.find((i) => i.id === 'persisted')).toBeTruthy();
    });
  });

  describe('item (read single)', () => {
    it('returns the item for an existing id', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      const item = o.item('notes', base, '1');
      expect(item?.title).toBe('First');
    });

    it('returns null for unknown id', () => {
      const o = new Overlay(workdir, 'pkg');
      o.ensure();
      expect(o.item('notes', base, '999')).toBeNull();
    });
  });
});
