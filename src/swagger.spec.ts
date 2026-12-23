/* eslint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions */
import { filterDocumentForFilesystem } from './swagger';

const makeDoc = () => ({
  paths: {
    '/api/servers/{id}/files/content': { put: {}, get: {}, delete: {} },
    '/api/servers/{id}/files/entries': { get: {} },
    '/api/servers/{id}/files/entry': { get: {}, delete: {} },
    '/api/servers/{id}/files/operations/{op}': { get: {} },
    '/health': { get: {} },
  },
});

describe('filterDocumentForFilesystem', () => {
  it('omits every files route when writes are off', () => {
    const doc = makeDoc();
    filterDocumentForFilesystem(doc, { writesEnabled: false, fileManagerEnabled: false });
    expect(Object.keys(doc.paths).filter((p) => p.includes('/files'))).toEqual([]);
    expect(doc.paths['/health']).toBeDefined();
  });

  it('keeps item-7 create and operations but removes manager routes when manager is off', () => {
    const doc = makeDoc();
    filterDocumentForFilesystem(doc, { writesEnabled: true, fileManagerEnabled: false });
    expect(
      Object.keys(doc.paths)
        .filter((p) => p.includes('/files'))
        .sort(),
    ).toEqual(['/api/servers/{id}/files/content', '/api/servers/{id}/files/operations/{op}']);
    expect(Object.keys(doc.paths['/api/servers/{id}/files/content'] ?? {})).toEqual(['put']);
    expect(
      (doc.paths['/api/servers/{id}/files/operations/{op}'] as Record<string, unknown>)['get'],
    ).toBeDefined();
  });

  it('documents all manager routes when manager is on', () => {
    const doc = makeDoc();
    filterDocumentForFilesystem(doc, { writesEnabled: true, fileManagerEnabled: true });
    expect(
      (doc.paths['/api/servers/{id}/files/entries'] as Record<string, unknown>)['get'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/entry'] as Record<string, unknown>)['get'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/entry'] as Record<string, unknown>)['delete'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/content'] as Record<string, unknown>)['put'],
    ).toBeDefined();
    expect(
      (doc.paths['/api/servers/{id}/files/content'] as Record<string, unknown>)['get'],
    ).toBeDefined();
  });
});
