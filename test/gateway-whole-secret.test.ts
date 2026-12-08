// What goes back to the caller is matched against whole secrets only (docs/security.md, "Threat model"). The shop's data is
// passed on as it came: a text that only shares some characters with a key is ordinary data, so nothing in it is
// replaced and nothing is withheld, and the answer is the same whatever the keys of the instance. Each whole secret,
// in each of its forms, is still removed, and audit records still have every piece of one redacted.
import { describe, expect, it, vi } from 'vitest';
import { FRAGMENT_LENGTH, redactDeep, SecretRedactor } from '../src/errors.js';
import { createWooCommerceGateway } from '../src/gateway.js';
import { writeAuditEvent } from '../src/woocommerce/audit.js';
import { resolveInstancePolicy, runInCallScope } from '../src/woocommerce/policy.js';
import { BASE, SHOP } from './helpers.js';

/** Made-up keys in WooCommerce's form: the consumer key begins with ck_, the consumer secret with cs_. */
const CONSUMER_KEY = 'ck_q7pz2vkm9wbr4tnx8ylc3hdj6fgs1que5ozt'; // gitleaks:allow
const CONSUMER_SECRET = 'cs_hd3lc8yrn4tbwm9kv2xp7qzue1sgf6jr0bva'; // gitleaks:allow
const PSEUDONYM_KEY = 'Pk9vR2mX7qL4tW8nZ3cB6hJ1sD5fG0yKe-Ua'; // gitleaks:allow
const OTHER = {
  consumerKey: 'ck_m4wb9kv2xp7qzu1sgf6jhd3lc8yrn4tz0eap', // gitleaks:allow
  consumerSecret: 'cs_x2vk9mwb4tnr8ylc3hdj6fgs1qeuz7pq5ram', // gitleaks:allow
  pseudonymKey: 'Lw3nX8vB2qR7mK4tZ9cH1jD6sF0gYp5e-Ua', // gitleaks:allow
};
const BASIC = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`, 'utf8').toString('base64');
const MARKER = '‹redacted›';

/** Each secret of an instance: the consumer key and secret, the Basic credentials and the host's pseudonym key. */
const SECRETS: Array<[string, string]> = [
  ['consumer key', CONSUMER_KEY],
  ['consumer secret', CONSUMER_SECRET],
  ['Basic credentials', BASIC],
  ['pseudonym key', PSEUDONYM_KEY],
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Keys {
  consumerKey: string;
  consumerSecret: string;
  pseudonymKey: string;
}

const OWN: Keys = { consumerKey: CONSUMER_KEY, consumerSecret: CONSUMER_SECRET, pseudonymKey: PSEUDONYM_KEY };

/** A gateway whose shop answers a customer with `customer`, and a list of customers with `list`. */
function gatewayFor(customer: Record<string, unknown>, keys: Keys = OWN, records?: unknown[], list: unknown[] = []) {
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = (String(input).split('?')[0] ?? '').slice(BASE.length);
    if (path === '/customers') return json(list);
    return json({ id: 1, ...customer });
  }) as typeof fetch;
  return createWooCommerceGateway({
    consumerKey: keys.consumerKey,
    consumerSecret: keys.consumerSecret,
    shopUrl: SHOP,
    maxAttempts: 1,
    fetchImpl,
    policy: { enableWrites: true, pseudonymKey: keys.pseudonymKey, ...(records ? { audit: record => void records.push(record) } : {}) },
  });
}

/** Every piece of FRAGMENT_LENGTH characters of a value. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
  return out;
}

describe('an answer that holds a piece of a secret', () => {
  for (const [name, secret] of SECRETS) {
    it(`is passed on unchanged, as data and as text (${name})`, async () => {
      // The known beginning (ck_, cs_, the base64 of ck_), a piece from the middle, and all but the last character.
      const customer = { first_name: secret.slice(0, 6), last_name: `${secret.slice(5, 17)} ${secret.slice(0, -1)}` };
      const result = await gatewayFor(customer).callTool('get_customer', { customerId: 1 });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject(customer);
      expect(result.content[0]?.text).toContain(JSON.stringify(result.structuredContent));
      expect(JSON.stringify(result)).not.toContain(MARKER);

      const list = pieces(secret)
        .slice(0, 8)
        .map((part, i) => ({ id: i + 1, first_name: part, last_name: secret.slice(i, i + 12) }));
      const listed = await gatewayFor({}, OWN, undefined, list).callTool('list_customers', {});
      expect(listed.isError).toBeUndefined();
      expect(JSON.stringify(listed)).not.toContain(MARKER);
      for (const row of list) {
        expect(JSON.stringify(listed.structuredContent)).toContain(row.first_name);
        expect(JSON.stringify(listed.structuredContent)).toContain(row.last_name);
      }
    });
  }

  it('is the same answer whatever the keys of the instance', async () => {
    // Many short values that share five characters with a secret; one of them shares six.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (const [, secret] of SECRETS) {
      const values = [...alphabet].map(next => `${secret.slice(0, 5)}${next}`);
      expect(values.filter(value => secret.includes(value)).length).toBeGreaterThanOrEqual(1);
      const list = values.map((value, i) => ({ id: i + 1, first_name: value, last_name: `${value} ${value}` }));
      const mine = await gatewayFor({}, OWN, undefined, list).callTool('list_customers', {});
      expect(mine.isError).toBeUndefined();
      for (const value of values) expect(JSON.stringify(mine.structuredContent)).toContain(`"${value} ${value}"`);
      expect(mine).toEqual(await gatewayFor({}, OTHER, undefined, list).callTool('list_customers', {}));
    }
  });

  it('is not changed in an error text either: an unknown field is named as it came', async () => {
    for (const [, secret] of SECRETS) {
      const piece = secret.slice(4, 12);
      const call = (keys: Keys) => gatewayFor({}, keys).callTool('get_customer', { customerId: 1, [piece]: 1 });
      const result = await call(OWN);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(piece);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(result).toEqual(await call(OTHER));
    }
  });
});

describe('a whole secret', () => {
  for (const [name, secret] of SECRETS) {
    it(`is still removed in each of its forms, from values and texts (${name})`, async () => {
      const encoded = encodeURIComponent(secret);
      const escaped = JSON.stringify(secret).slice(1, -1);
      const customer = { first_name: `before ${secret} after`, last_name: `k=${encoded}`, billing: { city: JSON.stringify({ k: secret }) } };
      const result = await gatewayFor(customer).callTool('get_customer', { customerId: 1 });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        first_name: `before ${MARKER} after`,
        last_name: `k=${MARKER}`,
        billing: { city: `{"k":"${MARKER}"}` },
      });
      const serialised = JSON.stringify(result);
      for (const form of [secret, encoded, escaped]) expect(serialised).not.toContain(form);
    });
  }

  it('is still removed from an error text', async () => {
    for (const [, secret] of SECRETS) {
      const result = await gatewayFor({}).callTool('get_customer', { customerId: 1, [`x${secret}`]: 1 });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(MARKER);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });
});

describe('the values for the host log (resolveChange)', () => {
  it('keeps a value that only shares some characters with a key, and leaves out one that holds the whole key', () => {
    const consumerKey = '4839201746385920';
    const keys = { ...OWN, consumerKey };
    const gw = gatewayFor({}, keys);
    const piece = gw.resolveChange('update_order_status', { orderId: 392017, status: 'completed' });
    expect(piece).toMatchObject({ ok: true, change: { values: { orderId: 392017, status: 'completed' } } });
    const whole = gw.resolveChange('update_order_status', { orderId: Number(consumerKey), status: 'completed' });
    expect(whole).toMatchObject({ ok: true, change: { values: { status: 'completed' } } });
    expect(whole.ok && 'orderId' in whole.change.values).toBe(false);
    // The same values whatever the keys of the instance.
    expect(piece).toEqual(gatewayFor({}, OTHER).resolveChange('update_order_status', { orderId: 392017, status: 'completed' }));
  });
});

describe('audit records', () => {
  it('still have every piece of a secret redacted: they never go back to the caller', async () => {
    const records: unknown[] = [];
    const gw = gatewayFor({ first_name: 'Ann' }, OWN, records);
    for (const [, secret] of SECRETS) {
      const piece = secret.slice(4, 12);
      await gw.callTool('get_customer', { customerId: 1 }, { caller: `person ${piece}`, requestId: 'r1' });
      await gw.callTool(`get_customer_${piece}`, {}, { caller: 'person-1', requestId: 'r2' });
    }
    expect(records.length).toBeGreaterThan(4);
    const written = JSON.stringify(records);
    for (const secret of [CONSUMER_KEY, CONSUMER_SECRET, PSEUDONYM_KEY]) {
      expect(pieces(secret).filter(part => written.includes(part))).toEqual([]);
    }
  });
});

describe('an audit record written with an instance redactor', () => {
  it('has every piece of a key redacted, in its reason and in an error', async () => {
    const records: unknown[] = [];
    const redactor = new SecretRedactor().addSecret(CONSUMER_KEY).addSecret(CONSUMER_SECRET);
    const policy = resolveInstancePolicy({ audit: record => void records.push(record) }, []);
    const piece = CONSUMER_SECRET.slice(4, 12);
    await runInCallScope({ policy, redactor }, () =>
      writeAuditEvent(
        { requestId: 'r1', tool: 'get_customer', action: 'error', reason: `reason ${piece}`, error: new Error(`failed ${CONSUMER_KEY.slice(3, 11)}`) },
        { redactor },
      ),
    );
    const written = JSON.stringify(records);
    expect(written).toContain(MARKER);
    for (const secret of [CONSUMER_KEY, CONSUMER_SECRET]) expect(pieces(secret).filter(part => written.includes(part))).toEqual([]);
  });

  it('gives the tool back in the error of a refused write with the whole secret removed only', async () => {
    const secret = OWN.consumerSecret;
    const piece = secret.slice(4, 12);
    const redactor = new SecretRedactor().addSecret(secret);
    const policy = resolveInstancePolicy(
      {
        audit: () => {
          throw new Error('sink is down');
        },
      },
      [],
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let message = '';
    try {
      await runInCallScope({ policy, redactor }, () =>
        writeAuditEvent({ requestId: 'r1', tool: `get_${piece}_${secret}`, action: 'start' }, { required: true }),
      );
    } catch (error) {
      message = (error as Error).message;
    } finally {
      stderr.mockRestore();
    }
    expect(message).toBe(`Audit log is not writable on this instance; get_${piece}_${MARKER} was not run.`);
  });
});

describe('SecretRedactor', () => {
  it('matches and redacts whole secrets only; forRecords also takes every piece', () => {
    const redactor = new SecretRedactor().addSecret(CONSUMER_SECRET);
    const piece = CONSUMER_SECRET.slice(0, 12);
    expect(redactor.matches(piece)).toBe(false);
    expect(redactor.redact(`a ${piece} b`)).toBe(`a ${piece} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor)).toEqual({ [piece]: [piece] });
    expect(redactor.matches(`a ${CONSUMER_SECRET} b`)).toBe(true);
    expect(redactor.redact(`a ${CONSUMER_SECRET} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [CONSUMER_SECRET]: [CONSUMER_SECRET] }, redactor)).toEqual({ [MARKER]: [MARKER] });

    expect(redactor.forRecords.matches(piece)).toBe(true);
    expect(redactor.forRecords.redact(`a ${piece} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.forRecords.redact(`a ${CONSUMER_SECRET} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor.forRecords)).toEqual({ [MARKER]: [MARKER] });
  });

  it('replaces the longer of two secrets first, so one that contains another is removed whole', () => {
    const redactor = new SecretRedactor().addSecret(CONSUMER_KEY.slice(0, 16)).addSecret(CONSUMER_KEY);
    expect(redactor.redact(`a ${CONSUMER_KEY} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.redact(`a ${CONSUMER_KEY.slice(0, 16)} b`)).toBe(`a ${MARKER} b`);
  });

  it('matches the Basic credentials whole and never by piece, in records either', () => {
    // Base64 of `ck_…:cs_…`: its beginning is the same for every WooCommerce key.
    const redactor = new SecretRedactor().addSecret(CONSUMER_KEY).addSecret(CONSUMER_SECRET).addDerived(BASIC);
    expect(redactor.matches(BASIC)).toBe(true);
    expect(redactor.redact(`x ${BASIC} y`)).toBe(`x ${MARKER} y`);
    for (const view of [redactor, redactor.forRecords]) {
      for (const part of [BASIC.slice(0, 12), BASIC.slice(8, 30), BASIC.slice(-12)]) {
        expect(view.matches(part), part).toBe(false);
        expect(view.redact(`a ${part} b`), part).toBe(`a ${part} b`);
      }
    }
    // The keys themselves are still taken by piece in records.
    expect(redactor.forRecords.matches(CONSUMER_KEY.slice(0, 8))).toBe(true);
    expect(redactor.forRecords.matches(CONSUMER_SECRET.slice(0, 8))).toBe(true);
  });
});
