import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { answerMediaType, utf8MediaType } from '../src/index.ts';

describe('answerMediaType', () => {
  const JSON_ONLY = ['application/json'];
  it('lets the answer be JSON when absent, or when the most specific range covering JSON has q above 0', () => {
    for (const header of [undefined, '', 'application/json', '*/*', 'application/*', 'text/html, application/json;q=0.1', 'application/json; charset=utf-8']) {
      assert.equal(answerMediaType(header, JSON_ONLY), 'application/json', String(header));
    }
    for (const header of ['text/html', 'application/xml', 'application/json;q=0', '*/*;q=0', 'application/json;q=0, */*', 'application/json;q=abc']) {
      assert.equal(answerMediaType(header, JSON_ONLY), null, header);
    }
  });

  it('gives the first of several types the header lets through, by the same rule for each', () => {
    const both = ['application/json', 'application/graphql-response+json'];
    assert.equal(answerMediaType(undefined, both), 'application/json');
    assert.equal(answerMediaType('*/*', both), 'application/json');
    assert.equal(answerMediaType('application/graphql-response+json', both), 'application/graphql-response+json');
    assert.equal(answerMediaType('application/json;q=0, */*', both), 'application/graphql-response+json');
    assert.equal(answerMediaType('application/json;q=0, application/graphql-response+json;q=0, */*', both), null);
    assert.equal(answerMediaType('application/*;q=0', both), null);
    assert.equal(answerMediaType('text/html', both), null);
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
