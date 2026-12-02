import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { acceptsJson, utf8MediaType } from '../src/index.ts';

describe('acceptsJson', () => {
  it('lets the answer be JSON when absent, or when the most specific range covering JSON has q above 0', () => {
    for (const header of [undefined, '', 'application/json', '*/*', 'application/*', 'text/html, application/json;q=0.1', 'application/json; charset=utf-8']) {
      assert.equal(acceptsJson(header), true, String(header));
    }
    for (const header of ['text/html', 'application/xml', 'application/json;q=0', '*/*;q=0', 'application/json;q=0, */*', 'application/json;q=abc']) {
      assert.equal(acceptsJson(header), false, header);
    }
  });
});

describe('utf8MediaType', () => {
  it('gives the media type, lowercased, without its parameters', () => {
    assert.equal(utf8MediaType('application/json'), 'application/json');
    assert.equal(utf8MediaType(' Application/JSON ; boundary=x'), 'application/json');
    assert.equal(utf8MediaType('application/json; charset=UTF-8'), 'application/json');
    assert.equal(utf8MediaType('application/json; charset="utf-8"'), 'application/json');
  });
  it('gives null for no header, or a charset other than UTF-8', () => {
    for (const header of [undefined, '', 'application/json; charset=latin1', 'application/json; charset=utf8', 'application/json; charset=']) {
      assert.equal(utf8MediaType(header), null, String(header));
    }
  });
});
