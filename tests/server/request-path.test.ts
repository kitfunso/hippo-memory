// The server reads the path that a proxy in front of it read: one that the URL parser would change is refused.
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../../src/base/errors/http-errors.js';
import { parseRequest } from '../../src/surface/server/request.js';

function parse(url: string): ReturnType<typeof parseRequest> {
  // SAFETY: parseRequest reads only the method and the url.
  return parseRequest({ method: 'GET', url } as IncomingMessage);
}

describe('parseRequest', () => {
  it.each([
    'http://other.example/v1/memories',
    'x:http://h/v1/memories',
    'x:///h/v1/memories',
    '*',
    '//v1/memories',
    '/\\v1/memories',
    '/v1\\memories',
    '/a/../v1/memories',
    '/./v1/memories',
    '/a/%2e%2E/v1/memories',
    '/a/.%2e/v1/memories',
    '/v1/memories/..',
    '/v1/memories/..?q=x',
  ])('refuses %s', (url) => {
    expect(() => parse(url)).toThrow(HttpError);
    expect(() => parse(url)).toThrow(
      expect.objectContaining({ status: 400, message: expect.stringContaining('one slash') }),
    );
  });

  it.each([
    ['/', '/', []],
    [
      '/v1/memories?q=../a//b\\c&tag=a%26b&tag=/../',
      '/v1/memories',
      [
        ['q', '../a//b\\c'],
        ['tag', 'a&b'],
        ['tag', '/../'],
      ],
    ],
    ['/v1/memories/.hidden', '/v1/memories/.hidden', []],
    ['/v1/memories/a..b', '/v1/memories/a..b', []],
    ['/v1/memories/...', '/v1/memories/...', []],
    ['/v1//memories', '/v1//memories', []],
    ['/v1/memories/%E2%82%AC', '/v1/memories/%E2%82%AC', []],
  ])('reads %s as %s', (url, path, query) => {
    const read = parse(url);
    expect(read.path).toBe(path);
    expect([...read.query]).toEqual(query);
  });
});
