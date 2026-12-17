import { describe, it, expect, vi } from 'vitest';
import {
  createRegistrar,
  ConfigurationError,
  ConsentRequiredError,
  NotImplementedError,
  NotFoundError,
  RegistrarError,
  Feature,
} from '../src/index';
import type { RequestConfig } from '../src/http';
import type { Contact } from '../src/index';

// Stub the provider's HttpClient so no network calls happen. `handler` receives
// each RequestConfig and returns the canned response body.
function stubHttp(provider: unknown, handler: (req: RequestConfig) => unknown): RequestConfig[] {
  const calls: RequestConfig[] = [];
  (provider as { http: { request: (req: RequestConfig) => Promise<unknown> } }).http.request = (
    req: RequestConfig
  ) => {
    calls.push(req);
    return Promise.resolve(handler(req));
  };
  return calls;
}

function godaddy() {
  return createRegistrar('godaddy', { apiKey: 'k', apiSecret: 's' });
}

describe('GoDaddy provider', () => {
  it('checkAvailability normalizes micro-unit prices to major units', async () => {
    const gd = godaddy();
    stubHttp(gd, () => ({
      domains: [
        { domain: 'example.com', available: true, price: 11_990_000, currency: 'USD', period: 1 },
        { domain: 'taken.com', available: false },
      ],
    }));

    const result = await gd.checkAvailability(['example.com', 'taken.com']);
    expect(result).toEqual([
      { domainName: 'example.com', available: true, price: 11.99, currency: 'USD', period: 1 },
      {
        domainName: 'taken.com',
        available: false,
        price: undefined,
        currency: undefined,
        period: undefined,
      },
    ]);
  });

  it('listDomains folds nameservers into one call via includes and maps them', async () => {
    const gd = godaddy();
    const calls = stubHttp(gd, () => [
      {
        domain: 'a.com',
        expires: '2027-01-01T00:00:00Z',
        renewAuto: true,
        locked: true,
        nameServers: ['ns1.example.net', 'ns2.example.net'],
      },
    ]);
    const domains = await gd.listDomains();
    expect(calls[0].path).toContain('includes=nameServers');
    expect(domains[0]).toMatchObject({
      domainName: 'a.com',
      autoRenew: true,
      locked: true,
      nameservers: ['ns1.example.net', 'ns2.example.net'],
    });
  });

  it('paginates at GoDaddy’s max page size and filters by search client-side', async () => {
    const gd = godaddy();
    // a short page (< max) terminates pagination
    const calls = stubHttp(gd, () => [
      { domain: 'foo.com' },
      { domain: 'bar.com' },
      { domain: 'foobar.com' },
    ]);
    const all = await gd.listDomains();
    expect(calls[0].path).toContain('limit=1000'); // GoDaddy's max page size
    expect(all).toHaveLength(3);

    const matched = await gd.listDomains({ search: 'foo' });
    expect(matched.map(d => d.domainName)).toEqual(['foo.com', 'foobar.com']);
  });

  it('reads privacy as on only while Domain Privacy is attached and the WHOIS is hidden', async () => {
    const gd = godaddy();
    stubHttp(gd, () => [
      { domain: 'hidden.com', privacy: true, exposeWhois: false },
      { domain: 'exposed.com', privacy: true, exposeWhois: true },
      { domain: 'none.us', privacy: false },
    ]);
    const domains = await gd.listDomains();
    expect(domains.map(d => [d.domainName, d.privacy])).toEqual([
      ['hidden.com', true],
      ['exposed.com', false],
      ['none.us', false],
    ]);
  });

  it('getContacts maps GoDaddy contact shape to the normalized Contact', async () => {
    const gd = godaddy();
    stubHttp(gd, () => ({
      domain: 'example.com',
      contactRegistrant: {
        nameFirst: 'Ada',
        nameLast: 'Lovelace',
        organization: 'Analytical Engines',
        email: 'ada@example.com',
        phone: '+1.4805551234',
        addressMailing: {
          address1: '1 Byron Way',
          city: 'London',
          state: '',
          postalCode: 'EC1',
          country: 'GB',
        },
      },
    }));

    const contacts = await gd.getContacts('example.com');
    expect(contacts.registrant).toEqual({
      firstName: 'Ada',
      lastName: 'Lovelace',
      organization: 'Analytical Engines',
      email: 'ada@example.com',
      phone: '+1.4805551234',
      fax: undefined,
      address1: '1 Byron Way',
      address2: undefined,
      city: 'London',
      state: '',
      postalCode: 'EC1',
      country: 'GB',
    });
    // absent roles come back undefined
    expect(contacts.admin).toBeUndefined();
  });

  it('getDnsRecords maps data to value; setDnsRecords maps value to data with a default TTL', async () => {
    const gd = godaddy();
    const getCalls = stubHttp(gd, () => [
      { type: 'A', name: '@', data: '203.0.113.10', ttl: 600 },
      { type: 'MX', name: '@', data: 'mail.example.com', ttl: 3600, priority: 10 },
    ]);
    const records = await gd.getDnsRecords('example.com');
    expect(records[0]).toMatchObject({ type: 'A', name: '@', value: '203.0.113.10', ttl: 600 });
    expect(records[1]).toMatchObject({ type: 'MX', value: 'mail.example.com', priority: 10 });
    expect(getCalls[0].path).toContain('/records');

    const putCalls = stubHttp(gd, () => '');
    await gd.setDnsRecords('example.com', [{ type: 'a', name: 'www', value: '203.0.113.20' }]);
    expect(putCalls[0].method).toBe('PUT');
    expect(putCalls[0].body).toEqual([{ type: 'A', name: 'www', data: '203.0.113.20', ttl: 3600 }]);
  });

  it('setAutoRenew PATCHes renewAuto', async () => {
    const gd = godaddy();
    const calls = stubHttp(gd, () => '');
    const res = await gd.setAutoRenew('example.com', true);
    expect(res.success).toBe(true);
    expect(calls[0]).toMatchObject({ method: 'PATCH', body: { renewAuto: true } });
  });

  it('getPricing throws for a bare TLD', async () => {
    const gd = godaddy();
    await expect(gd.getPricing('com')).rejects.toBeInstanceOf(NotImplementedError);
  });

  it('registerDomain fetches agreements then purchases with a consent block', async () => {
    const gd = godaddy();
    const registrant: Contact = {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '+1.4805551234',
      address1: '1 Byron Way',
      city: 'London',
      state: 'LDN',
      postalCode: 'EC1',
      country: 'GB',
    };
    const calls = stubHttp(gd, req => {
      if (req.path === '/v1/domains/agreements')
        return [{ agreementKey: 'DNRA' }, { agreementKey: 'DPA' }];
      return { orderId: 1 };
    });

    const res = await gd.registerDomain('example.com', {
      years: 2,
      contacts: { registrant },
      consent: { agreedBy: '203.0.113.7', agreedAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(res.success).toBe(true);

    // first call fetches agreements for the TLD
    expect(calls[0]).toMatchObject({
      path: '/v1/domains/agreements',
      query: { tlds: 'com', privacy: false },
    });
    // second call is the purchase carrying the consent block + contacts
    const purchase = calls[1];
    expect(purchase).toMatchObject({ method: 'POST', path: '/v1/domains/purchase' });
    const body = purchase.body as {
      consent: { agreementKeys: string[]; agreedBy: string; agreedAt: string };
      contactRegistrant: { nameFirst: string };
      contactAdmin: { nameFirst: string };
      period: number;
    };
    expect(body.consent).toEqual({
      agreementKeys: ['DNRA', 'DPA'],
      agreedBy: '203.0.113.7',
      agreedAt: '2026-01-01T00:00:00.000Z',
    });
    // omitted roles fall back to the registrant
    expect(body.contactAdmin.nameFirst).toBe('Ada');
    expect(body.period).toBe(2);
  });

  it('registerDomain rejects when consent is missing', async () => {
    const gd = godaddy();
    stubHttp(gd, () => []);
    await expect(
      gd.registerDomain('example.com', {
        contacts: {
          registrant: {
            firstName: 'A',
            lastName: 'B',
            email: 'a@b.com',
            phone: '+1.1',
            address1: 'x',
            city: 'y',
            postalCode: 'z',
            country: 'US',
          },
        },
      })
    ).rejects.toBeInstanceOf(ConsentRequiredError);
  });

  it('transferIn fetches transfer agreements then POSTs authCode + consent', async () => {
    const gd = godaddy();
    const calls = stubHttp(gd, req => {
      if (req.path === '/v1/domains/agreements') return [{ agreementKey: 'DTRA' }];
      return { orderId: 2 };
    });
    const res = await gd.transferIn('example.com', {
      authCode: 'EPP123',
      years: 1,
      consent: { agreedBy: '203.0.113.7', agreedAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(res.success).toBe(true);
    // agreements are fetched with forTransfer=true
    expect(calls[0]).toMatchObject({
      path: '/v1/domains/agreements',
      query: { tlds: 'com', privacy: false, forTransfer: true },
    });
    const transfer = calls[1];
    expect(transfer).toMatchObject({ method: 'POST', path: '/v1/domains/example.com/transfer' });
    const body = transfer.body as {
      authCode: string;
      consent: { agreementKeys: string[]; agreedBy: string };
      period: number;
    };
    expect(body.authCode).toBe('EPP123');
    expect(body.consent).toEqual({
      agreementKeys: ['DTRA'],
      agreedBy: '203.0.113.7',
      agreedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(body.period).toBe(1);
  });

  it('transferIn rejects when consent is missing', async () => {
    const gd = godaddy();
    stubHttp(gd, () => []);
    await expect(gd.transferIn('example.com', { authCode: 'EPP123' })).rejects.toBeInstanceOf(
      ConsentRequiredError
    );
  });

  it('setPrivacy(true) hides the WHOIS again through the v1 PATCH, with no consent', async () => {
    const gd = godaddy();
    const calls = stubHttp(gd, () => '');
    const on = await gd.setPrivacy('example.com', true);
    expect(on.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      path: '/v1/domains/example.com',
      body: { exposeWhois: false, exposeRegistrantOrganization: false },
    });
  });

  it('setPrivacy(false) exposes the WHOIS with the EXPOSE_WHOIS consent', async () => {
    const gd = godaddy();
    const calls = stubHttp(gd, () => '');
    const off = await gd.setPrivacy('example.com', false, {
      consent: { agreedBy: '203.0.113.7', agreedAt: '2026-11-03T00:00:00.000Z' },
    });
    expect(off.success).toBe(true);
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      path: '/v1/domains/example.com',
      body: {
        exposeWhois: true,
        consent: {
          agreementKeys: ['EXPOSE_WHOIS'],
          agreedBy: '203.0.113.7',
          agreedAt: '2026-11-03T00:00:00.000Z',
        },
      },
    });
    // the consent goes in the body, not on as a request option
    expect(calls[0]).not.toHaveProperty('consent');
  });

  it('setPrivacy(false) needs consent.agreedBy before any request', async () => {
    const gd = godaddy();
    const calls = stubHttp(gd, () => '');
    await expect(gd.setPrivacy('example.com', false)).rejects.toBeInstanceOf(ConsentRequiredError);
    await expect(
      gd.setPrivacy('example.com', false, { consent: { agreedBy: '' } })
    ).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(calls).toHaveLength(0);
  });

  it('getAuthCode reads authCode from the v1 domain-detail endpoint', async () => {
    const gd = godaddy();
    const calls = stubHttp(gd, () => ({ domain: 'example.com', authCode: 'EPP-abc123' }));
    expect(await gd.getAuthCode('example.com')).toBe('EPP-abc123');
    expect(calls[0].path).toBe('/v1/domains/example.com');
  });

  it('declares domain forwarding (v2 customer-scoped API)', () => {
    const gd = godaddy();
    expect(gd.supports(Feature.GetDomainForwarding)).toBe(true);
    expect(gd.supports(Feature.SetDomainForwarding)).toBe(true);
  });

  it('forwarding requires customerId to be configured', async () => {
    const gd = godaddy(); // no customerId
    await expect(gd.getDomainForwarding('example.com')).rejects.toBeInstanceOf(ConfigurationError);
    const res = await gd.setDomainForwarding('example.com', []);
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/customer ID/i);
  });

  it('getDomainForwarding uses the v2 path with a UUID customerId and maps read tokens', async () => {
    const uuid = '373a9a36-de96-4fb6-a005-beb658622652';
    const gd = createRegistrar('godaddy', { apiKey: 'k', apiSecret: 's', customerId: uuid });
    const calls = stubHttp(gd, () => [
      { fqdn: 'example.com', type: 'PERMANENT_REDIRECT', url: 'https://dest.example' },
      { fqdn: 'www.example.com', type: 'TEMPORARY_REDIRECT', url: 'https://dest.example/w' },
    ]);
    const forwards = await gd.getDomainForwarding('example.com');
    // no shopper-resolution call — the UUID is used directly
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(`/v2/customers/${uuid}/domains/forwards/example.com`);
    expect(forwards).toEqual([
      { host: '@', url: 'https://dest.example', type: 'permanent' },
      { host: 'www', url: 'https://dest.example/w', type: 'temporary' },
    ]);
  });

  it('getDomainForwarding treats a 404 as no forwarding', async () => {
    const gd = createRegistrar('godaddy', {
      apiKey: 'k',
      apiSecret: 's',
      customerId: '373a9a36-de96-4fb6-a005-beb658622652',
    });
    stubHttp(gd, () => {
      throw new NotFoundError('Resource not found');
    });
    await expect(gd.getDomainForwarding('example.com')).resolves.toEqual([]);
  });

  it('resolves a numeric shopper ID to a customer UUID via an sso-key lookup', async () => {
    const uuid = '373a9a36-de96-4fb6-a005-beb658622652';
    const gd = createRegistrar('godaddy', { apiKey: 'k', apiSecret: 's', customerId: '10000000' });
    const calls = stubHttp(gd, req => {
      if (req.path.startsWith('/v1/shoppers/')) return { shopperId: '10000000', customerId: uuid };
      return []; // the forwards read
    });
    await gd.getDomainForwarding('example.com');
    // first the shopper resolution (sso-key header), then the v2 forwards read
    expect(calls[0].path).toBe('/v1/shoppers/10000000');
    expect(calls[0].query).toMatchObject({ includes: 'customerId' });
    expect(calls[0].headers?.Authorization).toBe('sso-key k:s');
    expect(calls[1].path).toBe(`/v2/customers/${uuid}/domains/forwards/example.com`);
    // a second call reuses the memoized UUID (no repeat resolution)
    await gd.getDomainForwarding('example.com');
    expect(calls.filter(c => c.path.startsWith('/v1/shoppers/'))).toHaveLength(1);
  });

  it('a numeric shopper ID needs sso-key credentials to resolve (PAT alone fails)', async () => {
    const gd = createRegistrar(
      'godaddy',
      { apiToken: 'gd_pat_x', customerId: '10000000' },
      { environment: 'production' }
    );
    await expect(gd.getDomainForwarding('example.com')).rejects.toBeInstanceOf(ConfigurationError);
  });

  it('setDomainForwarding PUTs each rule with the write token and clears removed hosts', async () => {
    const uuid = '373a9a36-de96-4fb6-a005-beb658622652';
    const gd = createRegistrar('godaddy', { apiKey: 'k', apiSecret: 's', customerId: uuid });
    const calls = stubHttp(gd, req => {
      // current state read (getDomainForwarding): a www forward that will be removed
      if (req.method === undefined || req.method === 'GET') {
        return [{ fqdn: 'www.example.com', type: 'PERMANENT_REDIRECT', url: 'https://old' }];
      }
      return undefined;
    });
    const res = await gd.setDomainForwarding('example.com', [
      { host: '@', url: 'https://dest.example', type: 'permanent' },
    ]);
    expect(res.success).toBe(true);
    // www (no longer desired) is DELETEd; apex is PUT with the write-side token
    const del = calls.find(c => c.method === 'DELETE');
    expect(del?.path).toBe(`/v2/customers/${uuid}/domains/forwards/www.example.com`);
    const put = calls.find(c => c.method === 'PUT');
    expect(put?.path).toBe(`/v2/customers/${uuid}/domains/forwards/example.com`);
    expect(put?.body).toEqual({ type: 'REDIRECT_PERMANENT', url: 'https://dest.example' });
  });

  it('setDomainForwarding rejects masked forwards before any write', async () => {
    const uuid = '373a9a36-de96-4fb6-a005-beb658622652';
    const gd = createRegistrar('godaddy', { apiKey: 'k', apiSecret: 's', customerId: uuid });
    const calls = stubHttp(gd, () => []);
    const res = await gd.setDomainForwarding('example.com', [
      { host: '@', url: 'https://dest.example', type: 'masked' },
    ]);
    expect(res.success).toBe(false);
    // nothing was written
    expect(calls.some(c => c.method === 'PUT' || c.method === 'DELETE')).toBe(false);
  });

  // --- transfer-out approval (v2 customer-scoped) ---

  const UUID = '373a9a36-de96-4fb6-a005-beb658622652';
  const DOMAIN_V2 = `/v2/customers/${UUID}/domains/example.com`;
  const withCustomer = () =>
    createRegistrar('godaddy', { apiKey: 'k', apiSecret: 's', customerId: UUID });

  it('declares the transfer-out features', () => {
    const gd = godaddy();
    expect(gd.supports(Feature.GetTransferOut)).toBe(true);
    expect(gd.supports(Feature.ApproveTransferOut)).toBe(true);
    expect(gd.supports(Feature.RejectTransferOut)).toBe(true);
  });

  it('reading a transfer out needs no customerId; answering one does', async () => {
    const gd = godaddy(); // no customerId
    const calls = stubHttp(gd, () => ({ domain: 'example.com', status: 'ACTIVE' }));
    expect(await gd.getTransferOut('example.com')).toBeNull();
    expect(calls.map(c => c.path)).toEqual(['/v1/domains/example.com']);
    const res = await gd.approveTransferOut('example.com');
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/customer ID/i);
    expect(calls).toHaveLength(1);
  });

  it('getTransferOut reads the v1 domain status', async () => {
    const gd = godaddy();
    const cases: [string, string | null][] = [
      ['ACTIVE', null],
      ['PENDING_TRANSFER_OUT', 'pending'],
      ['PENDING_TRANSFER_OUT_UNDERAGE', 'pending'],
      ['PENDING_TRANSFER_OUT_ACK', 'approved'],
      ['PENDING_TRANSFER_OUT_NACK', 'rejected'],
      ['TRANSFERRED_OUT', 'completed'],
    ];
    for (const [rawStatus, status] of cases) {
      stubHttp(gd, () => ({ domain: 'example.com', status: rawStatus }));
      const t = await gd.getTransferOut('example.com');
      expect(t?.status ?? null).toBe(status);
    }
    stubHttp(gd, () => ({ domain: 'example.com', status: 'PENDING_TRANSFER_OUT' }));
    expect(await gd.getTransferOut('example.com')).toEqual({
      status: 'pending',
      rawStatus: 'PENDING_TRANSFER_OUT',
      requestedDate: null,
      expirationDate: null,
      completedDate: null,
    });
  });

  it('getTransferOut is null once the domain has left the account', async () => {
    const gd = godaddy();
    stubHttp(gd, () => {
      throw new NotFoundError('Domain not found');
    });
    expect(await gd.getTransferOut('example.com')).toBeNull();
  });

  // GoDaddy's answer to a transferOutAccept / transferOutReject POST, then to
  // the polls of its action.
  const answering = (action: (req: RequestConfig) => unknown) => (req: RequestConfig) =>
    req.method === 'POST' ? undefined : action(req);
  const now = () => new Date().toISOString();

  it('approveTransferOut and rejectTransferOut POST, then wait for the action to succeed', async () => {
    const gd = withCustomer();
    const calls = stubHttp(
      gd,
      answering(req => ({
        type: req.path.endsWith('ACCEPT') ? 'TRANSFER_OUT_ACCEPT' : 'TRANSFER_OUT_REJECT',
        status: 'SUCCESS',
        createdAt: now(),
      }))
    );
    expect(await gd.approveTransferOut('example.com')).toEqual({
      success: true,
      message: 'Transfer of example.com approved',
    });
    expect(calls[0]).toMatchObject({ method: 'POST', path: `${DOMAIN_V2}/transferOutAccept` });
    expect(calls[1].path).toBe(`${DOMAIN_V2}/actions/TRANSFER_OUT_ACCEPT`);
    expect(await gd.rejectTransferOut('example.com')).toEqual({
      success: true,
      message: 'Transfer of example.com rejected',
    });
    expect(calls[2]).toMatchObject({ method: 'POST', path: `${DOMAIN_V2}/transferOutReject` });
    expect(calls[3].path).toBe(`${DOMAIN_V2}/actions/TRANSFER_OUT_REJECT`);
  });

  it('approveTransferOut reports an action that failed, with GoDaddy’s reason', async () => {
    const gd = withCustomer();
    stubHttp(
      gd,
      answering(() => ({
        type: 'TRANSFER_OUT_ACCEPT',
        status: 'FAILED',
        createdAt: now(),
        reason: { code: 'CONFLICT', message: 'Domain is not pending transfer out' },
      }))
    );
    const res = await gd.approveTransferOut('example.com');
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/failed \(Domain is not pending transfer out\)/);
  });

  it('approveTransferOut waits past an earlier accept, and says pending if it runs long', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-03T06:14:00Z') });
    try {
      const gd = withCustomer();
      // an accept from an earlier transfer, then this one
      let polls = 0;
      stubHttp(
        gd,
        answering(() =>
          ++polls === 1
            ? { type: 'TRANSFER_OUT_ACCEPT', status: 'SUCCESS', createdAt: '2026-09-01T00:00:00Z' }
            : { type: 'TRANSFER_OUT_ACCEPT', status: 'SUCCESS', createdAt: now() }
        )
      );
      const approved = gd.approveTransferOut('example.com');
      await vi.runAllTimersAsync();
      expect(await approved).toEqual({
        success: true,
        message: 'Transfer of example.com approved',
      });
      expect(polls).toBe(2);

      const calls = stubHttp(
        gd,
        answering(() => ({ type: 'TRANSFER_OUT_ACCEPT', status: 'PENDING', createdAt: now() }))
      );
      const running = gd.approveTransferOut('example.com');
      await vi.runAllTimersAsync();
      expect(await running).toMatchObject({ success: true, pending: true });
      expect(calls.filter(c => c.method !== 'POST')).toHaveLength(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('approveTransferOut reports GoDaddy refusing it', async () => {
    const gd = withCustomer();
    stubHttp(gd, () => {
      throw new RegistrarError('Domain is not pending transfer out');
    });
    const res = await gd.approveTransferOut('example.com');
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/not pending transfer out/);
  });
});

describe('BaseRegistrar defaults', () => {
  it('unimplemented core methods reject with NotImplementedError', async () => {
    // cloudflare does not override these writes, so they fall through to BaseRegistrar
    // (updateContacts/transferIn are not available via the Cloudflare API)
    const cf = createRegistrar('cloudflare', { apiToken: 'x', accountId: 'y' });
    await expect(cf.updateContacts('example.com', {})).rejects.toBeInstanceOf(NotImplementedError);
    await expect(cf.transferIn('example.com', { authCode: 'x' })).rejects.toBeInstanceOf(
      NotImplementedError
    );
    // extended methods default to NotImplementedError too, unless a provider
    // declares them (Cloudflare declares email/domain forwarding but not these)
    await expect(cf.getAuthCode('example.com')).rejects.toBeInstanceOf(NotImplementedError);
    await expect(cf.getDnssec('example.com')).rejects.toBeInstanceOf(NotImplementedError);
    await expect(cf.disableDnssec('example.com')).rejects.toBeInstanceOf(NotImplementedError);
  });
});

// A PAT (apiToken) + production selects the modern v3 API surface.
function godaddyV3() {
  return createRegistrar('godaddy', { apiToken: 't' });
}

// read the Authorization header the provider configured on its HttpClient
function authHeaderOf(provider: unknown): string | undefined {
  return (provider as { http: { config: { headers?: Record<string, string> } } }).http.config
    .headers?.Authorization;
}

describe('GoDaddy auth + environment routing', () => {
  it('uses a Bearer header when a PAT is supplied', () => {
    expect(authHeaderOf(godaddyV3())).toBe('Bearer t');
  });

  it('uses an sso-key header when apiKey + apiSecret are supplied', () => {
    expect(authHeaderOf(godaddy())).toBe('sso-key k:s');
  });

  it('defaults to an sso-key header (rejected at request time) when no creds are supplied', () => {
    // construction stays lenient like the other providers; auth fails on the wire
    expect(authHeaderOf(createRegistrar('godaddy', {}))).toBe('sso-key :');
  });

  it('falls back to v1 in the sandbox even with a PAT (OTE has no v3)', async () => {
    const gd = createRegistrar('godaddy', { apiToken: 't' }, { environment: 'sandbox' });
    const calls = stubHttp(gd, () => []);
    await gd.listDomains();
    expect(calls[0].path).toContain('/v1/domains');
    // sandbox base host is OTE
    expect((gd as unknown as { http: { config: { baseUrl: string } } }).http.config.baseUrl).toBe(
      'https://api.ote-godaddy.com'
    );
  });
});

describe('GoDaddy v3 provider (production + PAT)', () => {
  it('checkAvailability reads v3 prices (minor units → major) and premium inventory', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, () => ({
      items: [
        {
          domain: 'example.com',
          available: true,
          inventory: 'REGISTRY',
          prices: [{ period: 1, price: { currencyCode: 'USD', value: 1199 } }],
        },
        {
          domain: 'premium.com',
          available: true,
          inventory: 'PREMIUM',
          prices: [{ period: 1, price: { currencyCode: 'USD', value: 500000 } }],
        },
        { domain: 'taken.com', available: false },
      ],
    }));
    const result = await gd.checkAvailability(['example.com', 'premium.com', 'taken.com']);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/v3/domains/check-availability',
      body: { domains: ['example.com', 'premium.com', 'taken.com'] },
    });
    expect(result[0]).toEqual({
      domainName: 'example.com',
      available: true,
      premium: false,
      price: 11.99,
      currency: 'USD',
      period: 1,
    });
    expect(result[1]).toMatchObject({ premium: true, price: 5000 });
    expect(result[2]).toMatchObject({ available: false, price: undefined });
  });

  it('getPricing reports registration and renewal from v3 terms', async () => {
    const gd = godaddyV3();
    stubHttp(gd, () => ({
      items: [
        {
          domain: 'example.com',
          available: true,
          prices: [
            {
              period: 1,
              price: { currencyCode: 'USD', value: 1199 },
              renewalPrice: { currencyCode: 'USD', value: 1999 },
            },
          ],
        },
      ],
    }));
    expect(await gd.getPricing('example.com')).toEqual({
      tld: 'com',
      currency: 'USD',
      registration: 11.99,
      renewal: 19.99,
    });
  });

  it('listDomains follows the rel="next" link and maps transferLock → locked', async () => {
    const gd = godaddyV3();
    let page = 0;
    const calls = stubHttp(gd, () => {
      page += 1;
      if (page === 1) {
        return {
          items: [
            {
              domain: 'a.com',
              transferLock: true,
              autoRenew: true,
              expiresAt: '2027-01-01T00:00:00Z',
              nameServers: ['ns1.x.net'],
            },
          ],
          links: [{ rel: 'next', href: 'https://api.godaddy.com/v3/domains/domain-names?pt=2' }],
        };
      }
      return { items: [{ domain: 'b.com' }], links: [] };
    });
    const domains = await gd.listDomains();
    expect(calls[0].path).toBe('/v3/domains/domain-names');
    expect(calls[1].path).toBe('https://api.godaddy.com/v3/domains/domain-names?pt=2');
    expect(domains.map(d => d.domainName)).toEqual(['a.com', 'b.com']);
    expect(domains[0]).toMatchObject({ locked: true, autoRenew: true, nameservers: ['ns1.x.net'] });
  });

  it('getDomain reads the v3 domain-names resource', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, () => ({
      domain: 'example.com',
      transferLock: false,
      privacy: true,
      renewBy: '2027-02-01T00:00:00Z',
    }));
    const d = await gd.getDomain('example.com');
    expect(calls[0].path).toBe('/v3/domains/domain-names/example.com');
    expect(d).toMatchObject({ domainName: 'example.com', locked: false, privacy: true });
  });

  it('getDomain reads privacy as off when v1 says the WHOIS is exposed', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, req =>
      req.path.startsWith('/v3/')
        ? { domain: 'example.com', privacy: true }
        : { domain: 'example.com', privacy: true, exposeWhois: true }
    );
    expect((await gd.getDomain('example.com')).privacy).toBe(false);
    expect(calls.map(c => c.path)).toEqual([
      '/v3/domains/domain-names/example.com',
      '/v1/domains/example.com',
    ]);
  });

  it('getDomain skips the v1 read when v3 reports no privacy', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, () => ({ domain: 'example.us', privacy: false }));
    expect((await gd.getDomain('example.us')).privacy).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('listDomains takes exposeWhois from one v1 list, matching IDNs by punycode', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, req =>
      req.path.startsWith('/v3/')
        ? {
            items: [
              { domain: 'hidden.com', privacy: true },
              { domain: 'exposed.com', privacy: true },
              { domain: 'xn--6lj.com', privacy: true },
            ],
            links: [],
          }
        : [
            { domain: 'hidden.com', privacy: true, exposeWhois: false },
            { domain: 'exposed.com', privacy: true, exposeWhois: true },
            { domain: 'ⴲ.com', privacy: true, exposeWhois: true },
          ]
    );
    const domains = await gd.listDomains();
    expect(domains.map(d => [d.domainName, d.privacy])).toEqual([
      ['hidden.com', true],
      ['exposed.com', false],
      ['xn--6lj.com', false],
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1].path).toMatch(/^\/v1\/domains\?/);
  });

  it('updateNameservers PUTs a bare array to the v3 nameservers subresource', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, () => '');
    await gd.updateNameservers('example.com', ['ns1.x.net', 'ns2.x.net']);
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      path: '/v3/domains/domain-names/example.com/nameservers',
      body: ['ns1.x.net', 'ns2.x.net'],
    });
  });

  it('getDnsRecords reads v3 zone records (items) and maps data → value', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, () => ({
      items: [{ recordId: 'r1', type: 'A', name: '@', data: '203.0.113.10', ttl: 600 }],
      links: [],
    }));
    const records = await gd.getDnsRecords('example.com');
    expect(calls[0].path).toBe('/v3/domains/zones/example.com/dns-records');
    expect(records[0]).toMatchObject({ type: 'A', name: '@', value: '203.0.113.10', ttl: 600 });
  });

  it('setDnsRecords diffs against current records: delete removed, add new, keep matched', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, req => {
      // the GET of current records (no method set by getV3Records)
      if (req.method === undefined && String(req.path).includes('/dns-records')) {
        return {
          items: [
            { recordId: 'keep', type: 'A', name: '@', data: '203.0.113.10', ttl: 3600 },
            { recordId: 'drop', type: 'TXT', name: '@', data: 'old', ttl: 3600 },
          ],
          links: [],
        };
      }
      return '';
    });
    const res = await gd.setDnsRecords('example.com', [
      { type: 'A', name: '@', value: '203.0.113.10' }, // unchanged → no write
      { type: 'CNAME', name: 'www', value: 'example.com' }, // new → POST
    ]);
    expect(res.success).toBe(true);
    const writes = calls
      .filter(c => c.method === 'DELETE' || c.method === 'POST' || c.method === 'PUT')
      .map(c => `${c.method} ${c.path}`);
    expect(writes).toEqual([
      'DELETE /v3/domains/zones/example.com/dns-records/drop',
      'POST /v3/domains/zones/example.com/dns-records',
    ]);
  });

  it('registerDomain runs the v3 quote → execute → poll flow', async () => {
    const gd = godaddyV3();
    const registrant: Contact = {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '+1.4805551234',
      address1: '1 Byron Way',
      city: 'London',
      state: 'LDN',
      postalCode: 'EC1',
      country: 'GB',
    };
    const calls = stubHttp(gd, req => {
      if (req.path === '/v3/domains/registration-quotes') {
        return {
          quoteToken: 'QT',
          requiredAgreements: [{ agreementType: 'DNRA' }],
          fees: [{ type: 'ICANN_FEE', fee: { currencyCode: 'USD', value: 18 } }],
        };
      }
      if (req.path === '/v3/domains/registrations')
        return { operationId: 'OP1', status: 'PENDING' };
      if (String(req.path).includes('/operations/')) return { status: 'COMPLETED' };
      return {};
    });
    const res = await gd.registerDomain('example.com', {
      years: 2,
      contacts: { registrant },
      nameservers: ['ns1.example.net', 'ns2.example.net'],
      consent: { agreedBy: '203.0.113.7', agreedAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(res.success).toBe(true);
    const register = calls.find(c => c.path === '/v3/domains/registrations');
    const body = register?.body as {
      domain: string;
      quoteToken: string;
      period: number;
      consent: { agreementTypes: string[]; acknowledgedFees?: unknown[]; agreedBy?: string };
      profile?: unknown;
    };
    expect(body.domain).toBe('example.com');
    expect(body.quoteToken).toBe('QT');
    expect(body.period).toBe(2);
    expect(body.consent.agreementTypes).toEqual(['DNRA']);
    // the quote carried fees, so they're echoed back verbatim
    expect(body.consent.acknowledgedFees).toEqual([
      { type: 'ICANN_FEE', fee: { currencyCode: 'USD', value: 18 } },
    ]);
    // v3 takes contacts from the account and derives agreedBy server-side:
    // the minimal body carries no `profile` and no `consent.agreedBy`
    expect(body.profile).toBeUndefined();
    expect(body.consent.agreedBy).toBeUndefined();
    // the Idempotency-Key header was sent
    expect((register?.headers as Record<string, string>)['Idempotency-Key']).toBeTruthy();
    // the async operation was polled
    expect(calls.some(c => String(c.path).includes('/operations/OP1'))).toBe(true);
    // post-registration: auto-renew asserted (defaults off) and nameservers applied
    const patch = calls.find(c => c.method === 'PATCH' && c.path === '/v1/domains/example.com');
    expect((patch?.body as { renewAuto: boolean }).renewAuto).toBe(false);
    const ns = calls.find(c => c.path === '/v3/domains/domain-names/example.com/nameservers');
    expect(ns?.body).toEqual(['ns1.example.net', 'ns2.example.net']);
  });

  it('registerDomain (v3) omits acknowledgedFees for a fee-less standard registration', async () => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, req => {
      if (req.path === '/v3/domains/registration-quotes') {
        // standard REGISTRY quote: requiredAgreements but no fees
        return { quoteToken: 'QT', requiredAgreements: [{ agreementType: 'API_DPA' }] };
      }
      if (req.path === '/v3/domains/registrations') return { operationId: 'OP', status: 'PENDING' };
      if (String(req.path).includes('/operations/')) return { status: 'COMPLETED' };
      return {};
    });
    const res = await gd.registerDomain('example.com', {
      contacts: {
        registrant: {
          firstName: 'A',
          lastName: 'B',
          email: 'a@b.com',
          phone: '+1.4805551234',
          address1: 'x',
          city: 'y',
          postalCode: 'z',
          country: 'US',
        },
      },
      consent: { agreedBy: '203.0.113.7' },
    });
    expect(res.success).toBe(true);
    const register = calls.find(c => c.path === '/v3/domains/registrations');
    const body = register?.body as { consent: { acknowledgedFees?: unknown[] } };
    // no quote fees → the field must be absent (the array is minItems:1)
    expect('acknowledgedFees' in body.consent).toBe(false);
  });

  it('registerDomain (v3) rejects when consent is missing', async () => {
    const gd = godaddyV3();
    stubHttp(gd, () => ({}));
    await expect(
      gd.registerDomain('example.com', {
        contacts: {
          registrant: {
            firstName: 'A',
            lastName: 'B',
            email: 'a@b.com',
            phone: '+1.1',
            address1: 'x',
            city: 'y',
            postalCode: 'z',
            country: 'US',
          },
        },
      })
    ).rejects.toBeInstanceOf(ConsentRequiredError);
  });
});

describe('v3 annual pricing', () => {
  it('marks premium samples so callers can exclude them from extension rates', async () => {
    const gd = godaddyV3();
    stubHttp(gd, () => ({
      items: [
        {
          inventory: 'REGISTRY_PREMIUM',
          prices: [{ period: 1, price: { currencyCode: 'USD', value: 8800 } }],
        },
      ],
    }));
    expect(await gd.getPricing('example.io')).toMatchObject({ premium: true, registration: 88 });
  });
  it.each([
    ['USD', 11.59],
    ['JPY', 1159],
    ['KWD', 1.159],
  ] as const)('scales %s minor units', async (currencyCode, expected) => {
    const gd = godaddyV3();
    const price = { currencyCode, value: 1159 };
    stubHttp(gd, () => ({
      items: [{ domain: 'example.com', prices: [{ period: 1, price, renewalPrice: price }] }],
    }));
    expect(await gd.getPricing('example.com')).toMatchObject({
      currency: currencyCode,
      registration: expected,
      renewal: expected,
    });
    expect((await gd.checkAvailability(['example.com']))[0].price).toBe(expected);
  });
  it.each([
    { period: 1, price: { value: 1 } },
    { period: 1, price: { currencyCode: 'ZZZ', value: 1 } },
    {
      period: 1,
      price: { currencyCode: 'JPY', value: 1 },
      renewalPrice: { currencyCode: 'USD', value: 2 },
    },
    { period: 2, renewalPrice: { currencyCode: 'USD', value: 2 } },
  ])('rejects ambiguous annual amounts %#', async term => {
    const gd = godaddyV3();
    stubHttp(gd, () => ({ items: [{ domain: 'example.com', prices: [term] }] }));
    await expect(gd.getPricing('example.com')).rejects.toThrow();
  });
});

describe('owned renewal quote', () => {
  const quote = {
    domain: 'xn--bcher-kva.example',
    period: 1,
    price: { currencyCode: 'USD', value: 1159 },
    quoteToken: 'never-echo',
  };
  it.each([
    ['USD', 11.59],
    ['JPY', 1159],
    ['KWD', 1.159],
  ] as const)('reads one %s quote without exposing the token', async (currency, renewal) => {
    const gd = godaddyV3();
    const calls = stubHttp(gd, () => ({
      ...quote,
      price: { ...quote.price, currencyCode: currency },
    }));
    expect(await gd.getRenewalQuote('BÜCHER.example.', { retries: 0, timeout: 15000 })).toEqual({
      domain: quote.domain,
      period: 1,
      renewal,
      currency,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/v3/domains/renewal-quotes',
      timeout: 15000,
      retries: 0,
      call: { intent: 'read', feature: 'getRenewalQuote' },
    });
    expect(calls[0].body).toEqual({ domain: quote.domain, period: 1 });
  });
  it('does not fall back to key auth or sandbox', async () => {
    for (const gd of [
      godaddy(),
      createRegistrar('godaddy', { apiToken: 't' }, { environment: 'sandbox' }),
    ]) {
      const calls = stubHttp(gd, () => quote);
      await expect(gd.getRenewalQuote(quote.domain)).rejects.toBeInstanceOf(NotImplementedError);
      expect(calls).toHaveLength(0);
    }
  });
  it.each([
    { domain: 'other.example' },
    { period: 2 },
    { price: { value: 1159 } },
    { price: null },
    ...[-1, 0.1, Number.MAX_SAFE_INTEGER + 1, '1159'].map(value => ({
      price: { value, currencyCode: 'USD' },
    })),
  ])('rejects invalid result %#', async change => {
    const gd = godaddyV3();
    stubHttp(gd, () => ({ ...quote, ...change }));
    await expect(gd.getRenewalQuote(quote.domain)).rejects.toThrow(/GoDaddy/);
  });
  it.each([
    [401, undefined],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [422, 'UNSUPPORTED_TLD'],
    [422, 'TOO_EARLY'],
    [422, 'NOT_RENEWABLE'],
    [429, 'RATE_LIMITED'],
    [503, 'UNAVAILABLE'],
    [200, 'MALFORMED'],
  ] as const)('sanitizes %s %s', async (status, issue) => {
    const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        status === 401
          ? null
          : status === 200
            ? 'never-echo'
            : JSON.stringify({
                code: 'ERROR',
                fields: [{ issue }],
                quoteToken: quote.quoteToken,
              }),
        { status, headers: { 'x-request-id': 'test-123' } }
      )
    );
    try {
      const result = await godaddyV3()
        .getRenewalQuote(quote.domain, { retries: status >= 400 && status < 429 ? 2 : 0 })
        .catch((e: unknown) => e);
      expect(result).toBeInstanceOf(RegistrarError);
      expect(String(result) + JSON.stringify(result)).not.toContain('never-echo');
      if (status !== 200)
        expect(result).toMatchObject({
          status,
          requestId: 'test-123',
          ...(issue ? { providerCode: 'ERROR', issue } : {}),
        });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls[0][0]).toBe('https://api.godaddy.com/v3/domains/renewal-quotes');
    } finally {
      transport.mockRestore();
    }
  });
  it('honors timeout and cancellation', async () => {
    const transport = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        (_input, init) =>
          new Promise((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          )
      );
    try {
      const gd = godaddyV3();
      await expect(
        gd.getRenewalQuote(quote.domain, { timeout: 5, retries: 0 })
      ).rejects.toMatchObject({ status: 408 });
      await expect(
        gd.getRenewalQuote(quote.domain, { signal: AbortSignal.abort() })
      ).rejects.toThrow(/abort/i);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      transport.mockRestore();
    }
  });
});
