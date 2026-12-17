import type {
  ConfigField,
  ConnectionResult,
  Contact,
  ContactSet,
  DnsRecord,
  Domain,
  DomainAvailability,
  DomainForward,
  DomainForwardType,
  ListDomainsOptions,
  OperationResult,
  RegisterDomainInput,
  RegistrationConsent,
  RegistrarOptions,
  RequestOptions,
  SetPrivacyOptions,
  RenewalQuote,
  TldPricing,
  TransferDomainInput,
  TransferOut,
  TransferOutStatus,
} from '../types';
import { REST_SAFE_METHODS } from '../http';
import { createDomain, filterDomains, parseDate, settableForwards } from '../utils';
import {
  ParsingError,
  ConfigurationError,
  ConsentRequiredError,
  NotFoundError,
  NotImplementedError,
  failedResult,
  toRegistrarError,
} from '../errors';
import { BaseRegistrar, selectBaseUrl } from '../registrar';
import { Feature, type RegistrarFeature } from '../features';
import type { RegistrarCredentials } from '../types';

// a mailing address as GoDaddy models it
interface GoDaddyAddress {
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
}

// a contact as GoDaddy models it (registrant / admin / tech / billing)
interface GoDaddyContact {
  nameFirst?: string;
  nameLast?: string;
  organization?: string;
  email?: string;
  phone?: string;
  fax?: string;
  addressMailing?: GoDaddyAddress;
}

interface GoDaddyDomain {
  domain: string;
  status?: string;
  createdAt?: string;
  expires?: string;
  renewDeadline?: string;
  renewAuto?: boolean;
  locked?: boolean;
  // Domain Privacy is attached (free on eligible TLDs); see `isPrivate`
  privacy?: boolean;
  // the contact details are shown in WHOIS (privacy level Off)
  exposeWhois?: boolean;
  nameServers?: string[];
  contactRegistrant?: GoDaddyContact;
  contactAdmin?: GoDaddyContact;
  contactTech?: GoDaddyContact;
  contactBilling?: GoDaddyContact;
  authCode?: string;
}

// one entry from POST /v1/domains/available; `price` is in micro-units of `currency`
interface GoDaddyAvailability {
  domain: string;
  available?: boolean;
  price?: number;
  currency?: string;
  period?: number;
}

interface GoDaddyAvailabilityResponse {
  domains?: GoDaddyAvailability[];
}

// a DNS record as GoDaddy models it
interface GoDaddyRecord {
  type: string;
  name: string;
  data: string;
  ttl?: number;
  priority?: number;
  weight?: number;
  port?: number;
}

// a legal agreement GoDaddy requires consent to before registering a TLD
interface GoDaddyAgreement {
  agreementKey: string;
  title?: string;
  url?: string;
}

// GoDaddy models forwarding as a per-fqdn resource under the v2 customer-scoped
// route /v2/customers/{customerId}/domains/forwards/{fqdn}. Note the asymmetry
// between the write and read enums: a write takes REDIRECT_PERMANENT (301) /
// REDIRECT_TEMPORARY (302) / MASKED (frame), but a read returns the *_REDIRECT
// spelling (PERMANENT_REDIRECT / TEMPORARY_REDIRECT). `mask` is only meaningful
// for MASKED. Verified live 2026-08-29.
interface GoDaddyForward {
  fqdn?: string;
  type?: string;
  url?: string;
  mask?: { title?: string; description?: string; keywords?: string };
}

// One entry of the v2 recent-actions list,
// GET /v2/customers/{customerId}/domains/{domain}/actions (`[]` when there are
// none, verified live 2026-10-31). An outbound transfer shows as a TRANSFER_OUT
// action while it's in progress; answering it logs TRANSFER_OUT_ACCEPT or
// TRANSFER_OUT_REJECT. `status` is ACCEPTED / AWAITING / PENDING / SUCCESS /
// FAILED / CANCELLED.
interface GoDaddyAction {
  type?: string;
  status?: string;
  createdAt?: string;
  completedAt?: string;
  reason?: { code?: string; message?: string };
}

// normalized DomainForwardType → the token the v2 write endpoint expects
const GD_FORWARD_TYPE: Record<'temporary' | 'permanent', string> = {
  permanent: 'REDIRECT_PERMANENT',
  temporary: 'REDIRECT_TEMPORARY',
};
// every token a v2 read might return → normalized DomainForwardType. Both the
// write spelling (REDIRECT_*) and the read spelling (*_REDIRECT) are accepted so
// the map is robust to either surface.
const GD_TYPE_TO_FORWARD: Record<string, DomainForwardType> = {
  REDIRECT_PERMANENT: 'permanent',
  REDIRECT_TEMPORARY: 'temporary',
  PERMANENT_REDIRECT: 'permanent',
  TEMPORARY_REDIRECT: 'temporary',
  MASKED: 'masked', // read-only; setDomainForwarding rejects it
};

// GoDaddy customerId is a UUID; a raw shopper/account number is not.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GoDaddy reports availability prices in micro-units (1,000,000 = 1 unit of currency)
const PRICE_MICRO_UNITS = 1_000_000;

// --- v3 API shapes ---------------------------------------------------------
// The v3 "Domain Lifecycle Management" API models money, domains, DNS, and
// registration differently from v1. These interfaces cover only the fields we
// read/write.

// v3 "Simple Money": `value` is an integer in the currency's minor units
// (cents for USD/EUR, whole units for zero-decimal currencies like JPY).
interface GdV3Money {
  currencyCode?: string;
  value?: number;
}

interface GdV3TermPrice {
  period?: number;
  price?: GdV3Money;
  renewalPrice?: GdV3Money;
}

interface GdV3Availability {
  domain: string;
  available?: boolean;
  prices?: GdV3TermPrice[];
  inventory?: string; // e.g. "STANDARD" | "PREMIUM"
}

interface GdV3Domain {
  domain: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  expiresAt?: string;
  renewBy?: string;
  autoRenew?: boolean;
  privacy?: boolean;
  transferLock?: boolean;
  nameServers?: string[];
}

interface GdV3Link {
  href: string;
  rel?: string;
}

interface GdV3DomainCollection {
  items?: GdV3Domain[];
  links?: GdV3Link[];
}

// one DNS record in a v3 zone; `recordId` is server-assigned and required to
// update/delete an individual record (v3 has no bulk replace).
interface GdV3DnsRecord {
  recordId?: string;
  name: string;
  type: string;
  data: string;
  ttl?: number;
  priority?: number;
  weight?: number;
  port?: number;
  service?: string;
  protocol?: string;
  flag?: number;
  tag?: string;
}

interface GdV3DnsRecordPage {
  items?: GdV3DnsRecord[];
  totalPages?: number;
  links?: GdV3Link[];
}

interface GdV3Fee {
  type: string;
  fee?: GdV3Money;
}

interface GdV3Agreement {
  agreementType: string;
  title?: string;
}

interface GdV3Quote {
  quoteToken?: string;
  requiredAgreements?: GdV3Agreement[];
  fees?: GdV3Fee[];
}

interface GdV3Registration {
  registrationId?: string;
  operationId?: string;
  status?: string;
}

interface GdV3Operation {
  operationId?: string;
  status?: string;
  error?: { code?: string; message?: string };
}

/**
 * GoDaddy Registrar
 * API docs: https://developer.godaddy.com/en/docs/api-users/domains
 *
 * GoDaddy runs two concurrent API surfaces and this provider is a hybrid:
 *
 *  - **v3** (Domain Lifecycle Management) — the modern surface, PAT/Bearer only.
 *    Covers discovery (availability/suggestions), registration (quote → execute),
 *    DNS records, nameservers, and list/get. It has **no** endpoints for the
 *    post-registration management operations.
 *  - **v1** — the legacy surface, accepts either a PAT or the deprecated
 *    `sso-key` credential. It's the only place renew, transfer, auto-renew,
 *    lock/unlock, privacy, and contact updates live, and the only surface OTE
 *    (the test environment) exposes — OTE has no v3.
 *
 * Routing (`useV3`): v3 is used only in production **with a PAT**. With an
 * sso-key, or against OTE/sandbox (which has no v3), every call falls back to
 * v1. The management operations above are always v1 regardless. This keeps the
 * full contract working in OTE (all-v1) while preferring v3 in production.
 *
 * Credentials: supply `apiToken` (a Personal Access Token) for production/v3, or
 * `apiKey` + `apiSecret` (an OTE Key/Secret) for sandbox testing. The auth
 * header is chosen automatically — `Bearer` when a token is present, else
 * `sso-key`.
 *
 * `registerDomain` / `transferIn` spend real money. In v3, register uses the
 * quote-then-execute flow (price-locked via `quoteToken`, agreements
 * acknowledged in the consent block); v3 takes the contact profile from the
 * account identity and derives `agreedBy` server-side, so only `consent` (the
 * agreement acknowledgement) is required. In v1 (OTE), register uses the legacy
 * purchase flow and requires `consent.agreedBy` = the consenting party's IP.
 * Callers omitting `consent` entirely get a `ConsentRequiredError`.
 */
export class GoDaddyRegistrar extends BaseRegistrar {
  readonly name = 'godaddy';
  // a REST API: GET and HEAD never change state
  static override readonly safeMethods = REST_SAFE_METHODS;

  static readonly displayName = 'GoDaddy';
  static readonly website = 'godaddy.com';
  static readonly helpText =
    'Create a Personal Access Token (PAT) at https://developer.godaddy.com and ' +
    "paste it here. The PAT is GoDaddy's modern credential: it unlocks the v3 " +
    'API (discovery, registration, DNS, nameservers) and also authenticates the ' +
    'legacy v1 API for management operations (renew, transfer, auto-renew, ' +
    'lock, privacy, contacts) — one token covers everything.';
  // Only the PAT is exposed for configuration — it is the sole credential
  // GoDaddy recommends going forward, and it covers every production operation.
  //
  // The legacy `apiKey` + `apiSecret` (sso-key) pair and the `customerId` field
  // are intentionally NOT advertised here. The code that consumes them is kept
  // (see `authHeader`, `useV3`, `resolveCustomerId`, and the forwarding methods)
  // so OTE/sandbox testing and direct programmatic use still work when those
  // values are passed in credentials explicitly. But because they are no longer
  // configurable, two capabilities are effectively unreachable through normal
  // (config-driven) setup:
  //   - OTE/sandbox, which needs an sso-key (`apiKey` + `apiSecret`), and
  //   - domain forwarding, which needs `customerId` (a customer UUID), plus an
  //     sso-key to resolve a numeric shopper ID to that UUID.
  // GoDaddy is deprecating the sso-key scheme in 2026, so this is the direction
  // of travel regardless.
  static readonly configFields: ConfigField[] = [
    { name: 'apiToken', label: 'API Token (PAT)', type: 'password', required: true },
  ];
  // GoDaddy's OTE ("Operational Test Environment") is its sandbox
  static readonly supportsSandbox = true;
  // Beyond core: domain forwarding, transfer-out auth code (the `authCode`
  // field on the v1 domain-detail response) and transfer-out approval.
  // Forwarding uses the v2 customer-scoped route
  // /v2/customers/{customerId}/domains/forwards/{fqdn} (the old v1
  // /v1/domains/forwards routes now 404); it requires `customerId` to be
  // configured — verified live 2026-08-29. Approving or rejecting a transfer
  // out is v2 customer-scoped too, so it needs `customerId` as well; reading
  // one takes only the v1 domain status. DNSSEC has no dedicated
  // endpoint (DS records go through the generic DNS API), and there's no
  // glue-record, email, or push-webhook API.
  static readonly extendedFeatures: readonly RegistrarFeature[] = [
    Feature.GetRenewalQuote,
    Feature.GetAuthCode,
    Feature.GetDomainForwarding,
    Feature.SetDomainForwarding,
    Feature.GetTransferOut,
    Feature.ApproveTransferOut,
    Feature.RejectTransferOut,
  ];

  // true → prefer the v3 API (production + PAT). false → all calls use v1
  // (sso-key auth, or OTE/sandbox where v3 does not exist).
  private readonly useV3: boolean;

  // memoized v2 customerId (UUID) resolution; see resolveCustomerId()
  private customerIdPromise?: Promise<string>;

  constructor(credentials: RegistrarCredentials, options?: RegistrarOptions) {
    const authHeader = GoDaddyRegistrar.authHeader(credentials);
    super(
      credentials,
      {
        baseUrl: selectBaseUrl('GoDaddy', options?.environment, {
          production: 'https://api.godaddy.com',
          sandbox: 'https://api.ote-godaddy.com',
        }),
        headers: {
          'Authorization': authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
      },
      options
    );
    // v3 requires a PAT and is not deployed to OTE, so only use it in production
    // when a token was supplied.
    this.useV3 = options?.environment !== 'sandbox' && !!credentials.apiToken;
  }

  // Choose the Authorization header: Bearer PAT if a token is supplied,
  // otherwise the legacy sso-key. Missing credentials produce a header that the
  // API rejects at request time (matching the other providers), rather than
  // throwing at construction.
  private static authHeader(credentials: RegistrarCredentials): string {
    if (credentials.apiToken) return `Bearer ${credentials.apiToken}`;
    return `sso-key ${credentials.apiKey ?? ''}:${credentials.apiSecret ?? ''}`;
  }

  override async testConnection(opts?: RequestOptions): Promise<ConnectionResult> {
    try {
      if (this.useV3) {
        await this.http.request<GdV3DomainCollection>({
          path: '/v3/domains/domain-names',
          query: { pageSize: 1 },
          ...opts,
        });
      } else {
        await this.http.request<GoDaddyDomain[]>({ path: '/v1/domains', ...opts });
      }
      return { success: true, message: 'Connection successful' };
    } catch (error) {
      return failedResult(error);
    }
  }

  override async listDomains(opts?: ListDomainsOptions): Promise<Domain[]> {
    const { search, ...reqOpts } = opts ?? {};
    const domains = this.useV3
      ? await this.listDomainsV3(reqOpts)
      : await this.listDomainsV1(reqOpts);
    return filterDomains(domains, search);
  }

  // v3: cursor-paginated collection; follow the rel="next" HATEOAS link. v3
  // omits `exposeWhois`, so when any domain has privacy attached, one v1 list
  // says which of them show their contact details anyway.
  private async listDomainsV3(reqOpts: RequestOptions): Promise<Domain[]> {
    const domains: Domain[] = [];
    let path = '/v3/domains/domain-names';
    let query: Record<string, string | number> | undefined = { pageSize: 200 }; // v3 max
    for (;;) {
      const res = await this.http.request<GdV3DomainCollection>({ path, query, ...reqOpts });
      for (const d of res.items ?? []) domains.push(this.toDomainV3(d));
      const next = (res.links ?? []).find(l => l.rel === 'next')?.href;
      if (!next || !res.items?.length) break;
      path = next; // absolute URL; HttpClient passes it through as-is
      query = undefined; // the next link already carries its cursor
    }
    if (domains.some(d => d.privacy)) {
      const exposed = new Set(
        (await this.listV1(reqOpts)).filter(d => d.exposeWhois).map(d => asciiName(d.domain))
      );
      for (const d of domains) if (exposed.has(asciiName(d.domainName))) d.privacy = false;
    }
    return domains;
  }

  private async listDomainsV1(reqOpts: RequestOptions): Promise<Domain[]> {
    return (await this.listV1(reqOpts)).map(d => this.toDomain(d));
  }

  // v1: `marker`-paginated array (marker = last domain name seen).
  private async listV1(reqOpts: RequestOptions): Promise<GoDaddyDomain[]> {
    // status filters exclude expired domains: visible (active), renewable
    // (expiring soon), redemption (grace period). statusGroups repeats in the
    // query string, so it is embedded in the path directly. `includes=nameServers`
    // folds nameservers into this list call (they are otherwise omitted). Its
    // page-size param is literally named `limit`, whose max is 1000.
    const statusGroups = 'statusGroups=VISIBLE&statusGroups=RENEWABLE&statusGroups=REDEMPTION';
    const perPage = 1000; // GoDaddy's maximum page size
    const domains: GoDaddyDomain[] = [];
    let marker: string | undefined;
    for (;;) {
      const markerParam = marker ? `&marker=${encodeURIComponent(marker)}` : '';
      const res = await this.http.request<GoDaddyDomain[]>({
        path: `/v1/domains?limit=${perPage}&includes=nameServers&${statusGroups}${markerParam}`,
        ...reqOpts,
      });
      const list = res ?? [];
      domains.push(...list);
      if (list.length < perPage) break;
      marker = list[list.length - 1]?.domain;
      if (!marker) break;
    }
    return domains;
  }

  override async getDomain(domainName: string, opts?: RequestOptions): Promise<Domain> {
    if (this.useV3) {
      const d = this.toDomainV3(
        await this.http.request<GdV3Domain>({
          path: `/v3/domains/domain-names/${encodeURIComponent(domainName)}`,
          ...opts,
        })
      );
      // v3 omits `exposeWhois`; v1 says whether privacy is actually on
      if (d.privacy) d.privacy = isPrivate(await this.getDomainV1(domainName, opts));
      return d;
    }
    return this.toDomain(await this.getDomainV1(domainName, opts));
  }

  private async getDomainV1(domainName: string, opts?: RequestOptions): Promise<GoDaddyDomain> {
    return this.http.request<GoDaddyDomain>({
      path: `/v1/domains/${encodeURIComponent(domainName)}`,
      ...opts,
    });
  }

  // getNameservers re-reads getDomain (GoDaddy has no dedicated NS endpoint), so
  // listing enrichment gains nothing from the fallback — skip it.
  override readonly requiresNameserversFetch = false;

  override async getNameservers(domainName: string, opts?: RequestOptions): Promise<string[]> {
    const domain = await this.getDomain(domainName, opts);
    return domain.nameservers;
  }

  /** Production PAT only. This request never executes the renewal. */
  override async getRenewalQuote(domain: string, opts?: RequestOptions): Promise<RenewalQuote> {
    if (!this.useV3)
      throw new NotImplementedError('GoDaddy renewal quotes require a production PAT');
    const ascii = quoteDomain(domain);
    const result = await this.http.request<{ domain?: string; period?: number; price?: GdV3Money }>(
      {
        ...opts,
        method: 'POST',
        path: '/v3/domains/renewal-quotes',
        body: { domain: ascii, period: 1 },
        safeErrorDetails: quoteErrorDetails,
      }
    );
    if (
      typeof result?.domain !== 'string' ||
      result.domain.toLowerCase() !== ascii ||
      result.period !== 1
    ) {
      throw new ParsingError('Unexpected GoDaddy renewal domain or term');
    }
    const renewal = moneyToMajor(result.price);
    if (renewal == null || !result.price?.currencyCode)
      throw new ParsingError('Missing GoDaddy renewal price');
    return { domain: ascii, period: 1, renewal, currency: result.price.currencyCode };
  }

  override async checkAvailability(
    domainNames: string[],
    opts?: RequestOptions
  ): Promise<DomainAvailability[]> {
    if (this.useV3) {
      // v3 bulk check: POST { domains: [...] }; the response wraps results in
      // `items` and prices are multi-term.
      const res = await this.http.request<{ items?: GdV3Availability[] }>({
        method: 'POST',
        path: '/v3/domains/check-availability',
        body: { domains: domainNames },
        ...opts,
      });
      return (res.items ?? []).map(d => {
        const term = pickTerm(d.prices);
        return {
          domainName: d.domain,
          available: d.available ?? false,
          premium: isPremiumInventory(d.inventory),
          price: moneyToMajor(term?.price),
          currency: term?.price?.currencyCode,
          period: term?.period,
        };
      });
    }
    // v1 bulk check: POST an array of domains. checkType=FULL consults the
    // registry (slower but authoritative) rather than GoDaddy's cache.
    const res = await this.http.request<GoDaddyAvailabilityResponse>({
      method: 'POST',
      path: '/v1/domains/available?checkType=FULL',
      body: domainNames,
      ...opts,
    });
    return (res.domains ?? []).map(d => ({
      domainName: d.domain,
      available: d.available ?? false,
      price: d.price != null ? d.price / PRICE_MICRO_UNITS : undefined,
      currency: d.currency,
      period: d.period,
    }));
  }

  /**
   * GoDaddy has no standalone TLD-pricing endpoint — registration price is
   * returned inline with an availability check. So `getPricing` requires a full
   * domain (e.g. "example.com"), checks its availability, and reports the
   * registration price. A bare TLD throws, since GoDaddy can't price a TLD
   * without a specific name. v3 may also include an annual renewal estimate.
   */
  override async getPricing(tldOrDomain: string, opts?: RequestOptions): Promise<TldPricing> {
    if (!tldOrDomain.includes('.')) {
      throw new NotImplementedError(
        `${this.name}: getPricing needs a full domain (e.g. "example.com"); ` +
          'GoDaddy exposes pricing only per-domain via availability, not per-TLD'
      );
    }
    const tld = tldOrDomain.slice(tldOrDomain.indexOf('.') + 1);
    if (this.useV3) {
      // v3 availability carries both registration and renewal price per term.
      const res = await this.http.request<{ items?: GdV3Availability[] }>({
        method: 'POST',
        path: '/v3/domains/check-availability',
        body: { domains: [tldOrDomain] },
        ...opts,
      });
      const term = res.items?.[0]?.prices?.find(p => p.period === 1);
      const currency = term?.price?.currencyCode ?? term?.renewalPrice?.currencyCode;
      if (
        !currency ||
        (term?.price && term.renewalPrice && term.renewalPrice.currencyCode !== currency)
      ) {
        throw new ParsingError('Missing or conflicting GoDaddy annual pricing currency');
      }
      return {
        tld,
        currency,
        ...(isPremiumInventory(res.items?.[0]?.inventory) ? { premium: true } : {}),
        registration: moneyToMajor(term?.price),
        renewal: moneyToMajor(term?.renewalPrice),
      };
    }
    const [result] = await this.checkAvailability([tldOrDomain], opts);
    return {
      tld,
      currency: result?.currency ?? 'USD',
      registration: result?.price,
    };
  }

  /**
   * Registers a domain via GoDaddy's purchase flow. Requires per-call `consent`
   * (with `agreedBy` = the consenting party's IP): this fetches the TLD's
   * agreement keys, then POSTs the purchase with a `consent` block referencing
   * them. GoDaddy requires all four contact roles, so any role the caller omits
   * falls back to the registrant.
   */
  override async registerDomain(
    domainName: string,
    input: RegisterDomainInput,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    const registrant = input.contacts.registrant;
    if (!registrant) {
      throw new Error(`${this.name}: registration requires at least a registrant contact`);
    }
    if (this.useV3) return this.registerDomainV3(domainName, input, opts);
    const tld = domainName.slice(domainName.indexOf('.') + 1);
    const privacy = input.privacy ?? false;
    const consent = await this.buildConsent(input.consent, tld, privacy, false, opts);

    const body = {
      domain: domainName,
      consent,
      contactRegistrant: toGoDaddyContact(registrant),
      contactAdmin: toGoDaddyContact(input.contacts.admin ?? registrant),
      contactTech: toGoDaddyContact(input.contacts.tech ?? registrant),
      contactBilling: toGoDaddyContact(input.contacts.billing ?? registrant),
      period: input.years ?? 1,
      privacy,
      renewAuto: input.autoRenew ?? false,
      ...(input.nameservers ? { nameServers: input.nameservers } : {}),
    };
    return this.mutate(
      { method: 'POST', path: '/v1/domains/purchase', body },
      `Domain ${domainName} registered successfully`,
      opts
    );
  }

  /**
   * v3 registration: quote-then-execute. First POST a quote for the domain/term
   * (price-locked via `quoteToken`, returns the agreements + fees to
   * acknowledge), then POST the registration with the token, a consent block
   * (acknowledging every required agreement + quoted fee), and the contact
   * profile. Registration is async (202), so poll the returned operation to
   * completion. Spends real money; there is no v3 sandbox, so this is
   * documented-but-unverified against a live purchase.
   */
  private async registerDomainV3(
    domainName: string,
    input: RegisterDomainInput,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    if (!input.consent) {
      throw new ConsentRequiredError(
        `${this.name}: registration requires \`consent\` (accepting the registration agreements)`
      );
    }
    const period = input.years ?? 1;
    const quote = await this.http.request<GdV3Quote>({
      method: 'POST',
      path: '/v3/domains/registration-quotes',
      body: { domain: domainName, period },
      ...opts,
    });
    if (!quote.quoteToken) {
      throw new Error(`${this.name}: registration quote did not return a quoteToken`);
    }
    // v3 wants a MINIMAL body for a standard REGISTRY registration:
    // `{ domain, period, quoteToken, consent }`. Two hard-won gotchas:
    //  - No `profile` block. Sending one (even just autoRenew/privacy) is
    //    rejected `INVALID_BODY`. Contacts come from the account identity
    //    (the quote's `resolved.contactSource: "ACCOUNT"`), and autoRenew /
    //    nameservers are applied as post-registration steps below.
    //  - `acknowledgedFees` must be OMITTED unless the quote carried fees
    //    (the array is `minItems: 1`, so `[]` is rejected). `agreedBy` is
    //    resolved server-side from the token + caller IP, so it's not sent.
    const consent = {
      agreementTypes: (quote.requiredAgreements ?? []).map(a => a.agreementType),
      agreedAt: input.consent.agreedAt ?? new Date().toISOString(),
      ...(quote.fees && quote.fees.length ? { acknowledgedFees: quote.fees } : {}),
    };
    const body = { domain: domainName, period, quoteToken: quote.quoteToken, consent };
    try {
      const reg = await this.http.request<GdV3Registration>({
        method: 'POST',
        path: '/v3/domains/registrations',
        body,
        // v3 requires an Idempotency-Key on every execute endpoint; a retry
        // with the same key returns the original result instead of double-buying
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        ...opts,
      });
      if (reg.operationId) await this.pollOperation(reg.operationId, opts);
    } catch (error) {
      return failedResult(error);
    }
    // Post-registration: the minimal body can't carry these, so apply the
    // caller's intent now. GoDaddy registers with the account's default
    // auto-renew (typically ON), so always assert the requested value.
    const warnings: string[] = [];
    try {
      await this.setAutoRenew(domainName, input.autoRenew ?? false, opts);
    } catch (error) {
      warnings.push(`auto-renew not applied (${toRegistrarError(error).message})`);
    }
    if (input.nameservers) {
      try {
        await this.updateNameservers(domainName, input.nameservers, opts);
      } catch (error) {
        warnings.push(`nameservers not applied (${toRegistrarError(error).message})`);
      }
    }
    const suffix = warnings.length ? ` (registered, but ${warnings.join('; ')})` : '';
    return { success: true, message: `Domain ${domainName} registered successfully${suffix}` };
  }

  /**
   * Poll a v3 async operation until it leaves the pending states. GoDaddy
   * reports COMPLETED / SUCCESS on success and FAILED / ERROR (with an `error`
   * body) on failure; a failed operation throws.
   */
  private async pollOperation(
    operationId: string,
    opts?: RequestOptions,
    attempts = 10,
    delayMs = 1500
  ): Promise<void> {
    for (let i = 0; i < attempts; i++) {
      const op = await this.http.request<GdV3Operation>({
        path: `/v3/domains/operations/${encodeURIComponent(operationId)}`,
        ...opts,
      });
      const status = (op.status ?? '').toUpperCase();
      if (status === 'COMPLETED' || status === 'SUCCESS' || status === 'SUCCEEDED') return;
      if (status === 'FAILED' || status === 'ERROR') {
        throw new Error(op.error?.message ?? `operation ${operationId} failed`);
      }
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    // still pending after the budget — treat as accepted; the caller can re-check
  }

  /**
   * Transfers a domain in with its auth code. GoDaddy's transfer body is much
   * smaller than a purchase — just the auth code + a `consent` block (fetched
   * with `forTransfer=true`, since transfer agreements can differ) + optional
   * period/renewAuto/privacy. No contacts: the existing registration's carry
   * over. v3 has no transfer endpoint, so this is always the v1 flow (which is
   * also what OTE exposes for testing).
   */
  override async transferIn(
    domainName: string,
    input: TransferDomainInput,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    const tld = domainName.slice(domainName.indexOf('.') + 1);
    const privacy = input.privacy ?? false;
    const consent = await this.buildConsent(input.consent, tld, privacy, true, opts);

    const body: Record<string, unknown> = {
      authCode: input.authCode,
      consent,
      privacy,
      renewAuto: input.autoRenew ?? false,
    };
    if (input.years != null) body.period = input.years;
    return this.mutate(
      { method: 'POST', path: `/v1/domains/${encodeURIComponent(domainName)}/transfer`, body },
      `Domain ${domainName} transfer requested successfully`,
      opts
    );
  }

  /**
   * Builds the GoDaddy `consent` block shared by register and transfer: validates
   * consent is present (with `agreedBy`), fetches the agreement keys for the TLD
   * (register vs. transfer agreements differ, hence `forTransfer`), and stamps
   * `agreedAt`.
   */
  private async buildConsent(
    consent: RegistrationConsent | undefined,
    tld: string,
    privacy: boolean,
    forTransfer: boolean,
    opts?: RequestOptions
  ): Promise<{ agreementKeys: string[]; agreedAt: string; agreedBy: string }> {
    if (!consent) {
      throw new ConsentRequiredError(
        `${this.name}: this operation requires consent — supply \`consent\` ` +
          '(accepting the registration agreements)'
      );
    }
    if (!consent.agreedBy) {
      throw new ConsentRequiredError(
        `${this.name}: consent.agreedBy is required and must be the consenting party's IP address`
      );
    }
    const query: Record<string, string | number | boolean> = { tlds: tld, privacy };
    if (forTransfer) query.forTransfer = true;
    const agreements = await this.http.request<GoDaddyAgreement[]>({
      path: '/v1/domains/agreements',
      query,
      ...opts,
    });
    const agreementKeys = (agreements ?? []).map(a => a.agreementKey);
    if (agreementKeys.length === 0) {
      throw new ConsentRequiredError(`${this.name}: no agreements were returned for .${tld}`);
    }
    return {
      agreementKeys,
      agreedAt: consent.agreedAt ?? new Date().toISOString(),
      agreedBy: consent.agreedBy,
    };
  }

  override async renewDomain(
    domainName: string,
    years = 1,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    return this.mutate(
      {
        method: 'POST',
        path: `/v1/domains/${encodeURIComponent(domainName)}/renew`,
        body: { period: years },
      },
      'Domain renewed successfully',
      opts
    );
  }

  override async setAutoRenew(
    domainName: string,
    enabled: boolean,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    return this.mutate(
      {
        method: 'PATCH',
        path: `/v1/domains/${encodeURIComponent(domainName)}`,
        body: { renewAuto: enabled },
      },
      `Auto-renew ${enabled ? 'enabled' : 'disabled'} successfully`,
      opts
    );
  }

  override async updateNameservers(
    domainName: string,
    nameservers: string[],
    opts?: RequestOptions
  ): Promise<OperationResult> {
    if (nameservers.length < 1 || nameservers.length > 13) {
      throw new Error('GoDaddy requires 1-13 nameservers');
    }
    if (this.useV3) {
      // v3 replaces nameservers with a dedicated PUT; the body is a bare array.
      // Like /registrations, this execute endpoint requires an Idempotency-Key.
      return this.mutate(
        {
          method: 'PUT',
          path: `/v3/domains/domain-names/${encodeURIComponent(domainName)}/nameservers`,
          body: nameservers,
          headers: { 'Idempotency-Key': crypto.randomUUID() },
        },
        'Nameservers updated successfully',
        opts
      );
    }
    return this.mutate(
      {
        method: 'PATCH',
        path: `/v1/domains/${encodeURIComponent(domainName)}`,
        body: { nameServers: nameservers },
      },
      'Nameservers updated successfully',
      opts
    );
  }

  override async lockDomain(domainName: string, opts?: RequestOptions): Promise<OperationResult> {
    return this.mutate(
      {
        method: 'PATCH',
        path: `/v1/domains/${encodeURIComponent(domainName)}`,
        body: { locked: true },
      },
      'Domain locked successfully',
      opts
    );
  }

  override async unlockDomain(domainName: string, opts?: RequestOptions): Promise<OperationResult> {
    return this.mutate(
      {
        method: 'PATCH',
        path: `/v1/domains/${encodeURIComponent(domainName)}`,
        body: { locked: false },
      },
      'Domain unlocked successfully',
      opts
    );
  }

  /**
   * GoDaddy's WHOIS privacy (Domain Privacy, free on eligible TLDs since 2020)
   * has three levels: On, Limited (organization, state and country shown) and
   * Off. The API sets the level with `exposeWhois` / `exposeRegistrantOrganization`
   * on the v1 domain PATCH; the domain's `privacy` flag only says the feature is
   * attached and stays true at every level. Enabling hides the contact details
   * again and needs no consent. Disabling publishes them, which GoDaddy accepts
   * only with the EXPOSE_WHOIS agreement, so it needs `consent.agreedBy` (the
   * consenting party's IP address). Both apply asynchronously: reads catch up
   * within about a minute.
   */
  override async setPrivacy(
    domainName: string,
    enabled: boolean,
    opts?: SetPrivacyOptions
  ): Promise<OperationResult> {
    const { consent, ...reqOpts } = opts ?? {};
    let body: Record<string, unknown>;
    if (enabled) {
      body = { exposeWhois: false, exposeRegistrantOrganization: false };
    } else {
      if (!consent?.agreedBy) {
        throw new ConsentRequiredError(
          `${this.name}: turning privacy off publishes the contact details in WHOIS, which ` +
            "needs consent — supply `consent.agreedBy` (the consenting party's IP address)"
        );
      }
      body = {
        exposeWhois: true,
        consent: {
          agreementKeys: ['EXPOSE_WHOIS'],
          agreedAt: consent.agreedAt ?? new Date().toISOString(),
          agreedBy: consent.agreedBy,
        },
      };
    }
    return this.mutate(
      { method: 'PATCH', path: `/v1/domains/${encodeURIComponent(domainName)}`, body },
      `Privacy ${enabled ? 'enabled' : 'disabled'} successfully`,
      reqOpts
    );
  }

  override async getContacts(domainName: string, opts?: RequestOptions): Promise<ContactSet> {
    // v3's domain record omits contacts, so read them from v1 in both modes.
    const d = await this.http.request<GoDaddyDomain>({
      path: `/v1/domains/${encodeURIComponent(domainName)}`,
      ...opts,
    });
    return {
      registrant: fromGoDaddyContact(d.contactRegistrant),
      admin: fromGoDaddyContact(d.contactAdmin),
      tech: fromGoDaddyContact(d.contactTech),
      billing: fromGoDaddyContact(d.contactBilling),
    };
  }

  override async updateContacts(
    domainName: string,
    contacts: ContactSet,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    // include only the roles the caller supplied
    const body: Record<string, GoDaddyContact> = {};
    if (contacts.registrant) body.contactRegistrant = toGoDaddyContact(contacts.registrant);
    if (contacts.admin) body.contactAdmin = toGoDaddyContact(contacts.admin);
    if (contacts.tech) body.contactTech = toGoDaddyContact(contacts.tech);
    if (contacts.billing) body.contactBilling = toGoDaddyContact(contacts.billing);
    if (Object.keys(body).length === 0) {
      throw new Error('GoDaddy updateContacts requires at least one contact');
    }
    return this.mutate(
      { method: 'PATCH', path: `/v1/domains/${encodeURIComponent(domainName)}/contacts`, body },
      'Contacts updated successfully',
      opts
    );
  }

  override async getDnsRecords(domainName: string, opts?: RequestOptions): Promise<DnsRecord[]> {
    if (this.useV3) {
      return (await this.getV3Records(domainName, opts)).map(fromV3Record);
    }
    const records = await this.http.request<GoDaddyRecord[]>({
      path: `/v1/domains/${encodeURIComponent(domainName)}/records`,
      ...opts,
    });
    return (records ?? []).map(r => ({
      type: r.type,
      name: r.name,
      value: r.data,
      ttl: r.ttl,
      priority: r.priority,
      weight: r.weight,
      port: r.port,
    }));
  }

  /**
   * Replaces the entire record set (full-replace semantics): any record not
   * present in `records` is removed. GoDaddy requires a minimum TTL of 600
   * seconds, so records without an explicit TTL default to 3600.
   *
   * v1 does this in one bulk PUT. v3 has no bulk endpoint — only per-record
   * POST/PUT/DELETE — so the v3 path diffs the desired set against the current
   * one (keyed by type+name+value): delete records no longer wanted, add new
   * ones, and PUT matched records whose TTL/priority/etc. changed.
   */
  override async setDnsRecords(
    domainName: string,
    records: DnsRecord[],
    opts?: RequestOptions
  ): Promise<OperationResult> {
    if (this.useV3) return this.setDnsRecordsV3(domainName, records, opts);
    const body: GoDaddyRecord[] = records.map(r => {
      const record: GoDaddyRecord = {
        type: r.type.toUpperCase(),
        name: r.name,
        data: r.value,
        ttl: r.ttl ?? 3600,
      };
      if (r.priority != null) record.priority = r.priority;
      if (r.weight != null) record.weight = r.weight;
      if (r.port != null) record.port = r.port;
      return record;
    });
    return this.mutate(
      { method: 'PUT', path: `/v1/domains/${encodeURIComponent(domainName)}/records`, body },
      'DNS records updated successfully',
      opts
    );
  }

  // Read every DNS record in a v3 zone, following pagination.
  private async getV3Records(domainName: string, opts?: RequestOptions): Promise<GdV3DnsRecord[]> {
    const zone = encodeURIComponent(domainName);
    const records: GdV3DnsRecord[] = [];
    let path: string | undefined = `/v3/domains/zones/${zone}/dns-records`;
    let query: Record<string, string | number> | undefined = { pageSize: 100 }; // v3 max
    while (path) {
      const page: GdV3DnsRecordPage = await this.http.request<GdV3DnsRecordPage>({
        path,
        query,
        ...opts,
      });
      for (const r of page.items ?? []) records.push(r);
      const next = (page.links ?? []).find(l => l.rel === 'next')?.href;
      path = next && page.items?.length ? next : undefined;
      query = undefined;
    }
    return records;
  }

  private async setDnsRecordsV3(
    domainName: string,
    records: DnsRecord[],
    opts?: RequestOptions
  ): Promise<OperationResult> {
    const zone = encodeURIComponent(domainName);
    const base = `/v3/domains/zones/${zone}/dns-records`;
    try {
      const current = await this.getV3Records(domainName, opts);
      const currentByKey = new Map(current.map(r => [dnsKeyV3(r), r]));
      const desired = records.map(toV3Record);
      const desiredKeys = new Set(desired.map(dnsKeyV3));

      // delete records that are no longer desired
      for (const r of current) {
        if (!desiredKeys.has(dnsKeyV3(r)) && r.recordId) {
          await this.http.request({
            method: 'DELETE',
            path: `${base}/${encodeURIComponent(r.recordId)}`,
            ...opts,
          });
        }
      }
      // add new records; update matched records whose fields changed
      for (const d of desired) {
        const existing = currentByKey.get(dnsKeyV3(d));
        if (!existing) {
          await this.http.request({ method: 'POST', path: base, body: d, ...opts });
        } else if (existing.recordId && dnsFieldsDiffer(existing, d)) {
          await this.http.request({
            method: 'PUT',
            path: `${base}/${encodeURIComponent(existing.recordId)}`,
            body: d,
            ...opts,
          });
        }
      }
      return { success: true, message: 'DNS records updated successfully' };
    } catch (error) {
      return failedResult(error);
    }
  }

  // --- extended capabilities ---------------------------------------------

  /**
   * Resolve the configured `customerId` to the UUID the v2 API expects, memoized
   * for the instance's lifetime. GoDaddy's v2 customer-scoped routes key on a
   * customer **UUID**, which differs from the numeric shopper/account ID shown in
   * most dashboards. Callers may configure either:
   *   - a UUID → used directly, and
   *   - a numeric shopper ID → resolved via `GET /v1/shoppers/{id}?includes=customerId`.
   * The shopper lookup is **sso-key-only** (it rejects a PAT with 401), so
   * resolving a numeric ID requires `apiKey` + `apiSecret`; supplying the UUID
   * directly avoids that dependency. Throws a ConfigurationError when
   * `customerId` is absent, or a clear error when a numeric ID can't be resolved.
   */
  private async resolveCustomerId(opts?: RequestOptions): Promise<string> {
    const configured = this.credentials.customerId?.trim();
    if (!configured) {
      throw new ConfigurationError(
        `${this.name}: domain forwarding and transfer-out approval use the v2 ` +
          'customer-scoped API, which requires a customer ID. Set `customerId` to ' +
          'your GoDaddy customer UUID ' +
          '(or your numeric shopper/account ID, which will be resolved to the UUID).'
      );
    }
    if (UUID_RE.test(configured)) return configured;
    // numeric shopper ID → resolve to the customer UUID (sso-key only)
    return (this.customerIdPromise ??= (async () => {
      if (!this.credentials.apiKey || !this.credentials.apiSecret) {
        throw new ConfigurationError(
          `${this.name}: resolving a numeric shopper ID ("${configured}") to a customer ` +
            'UUID requires an sso-key (apiKey + apiSecret); the shopper lookup rejects a ' +
            'PAT. Either supply the customer UUID directly as `customerId`, or add sso-key ' +
            'credentials.'
        );
      }
      try {
        const shopper = await this.http.request<{ customerId?: string }>({
          // resolution is sso-key-only, so send the sso-key header explicitly
          // rather than the instance default (which may be a Bearer PAT).
          path: `/v1/shoppers/${encodeURIComponent(configured)}`,
          query: { includes: 'customerId' },
          headers: {
            Authorization: `sso-key ${this.credentials.apiKey}:${this.credentials.apiSecret}`,
          },
          ...opts,
        });
        if (!shopper.customerId) {
          throw new Error('response did not include a customerId');
        }
        return shopper.customerId;
      } catch (error) {
        this.customerIdPromise = undefined; // allow a later retry
        throw new ConfigurationError(
          `${this.name}: could not resolve shopper ID "${configured}" to a customer UUID ` +
            `(${toRegistrarError(error).message}). Supply the customer UUID directly as ` +
            '`customerId`.'
        );
      }
    })());
  }

  /**
   * Read URL forwarding via the v2 customer-scoped route
   * GET /v2/customers/{customerId}/domains/forwards/{fqdn}?includeSubs=true.
   * GoDaddy keys forwarding by fqdn (the domain or a subdomain), so each entry
   * maps to a DomainForward whose `host` is relative to the apex ("@" = domain).
   * A domain with no forwarding returns 404, which we treat as an empty list.
   */
  override async getDomainForwarding(
    domainName: string,
    opts?: RequestOptions
  ): Promise<DomainForward[]> {
    const customerId = await this.resolveCustomerId(opts);
    let forwards: GoDaddyForward[];
    try {
      forwards = await this.http.request<GoDaddyForward[]>({
        path: this.forwardPath(customerId, domainName),
        query: { includeSubs: true },
        ...opts,
      });
    } catch (error) {
      if (error instanceof NotFoundError) return [];
      throw error;
    }
    return (forwards ?? []).map(f => ({
      host: fqdnToHost(f.fqdn ?? domainName, domainName),
      url: f.url ?? '',
      type: GD_TYPE_TO_FORWARD[(f.type ?? '').toUpperCase()] ?? 'permanent',
    }));
  }

  /**
   * Replace URL forwarding (full replace; an empty list clears it). GoDaddy has
   * no bulk endpoint — forwarding is a per-fqdn PUT/DELETE — so we read the
   * current forwards, DELETE any fqdn no longer wanted, then PUT each desired
   * rule to /v2/customers/{customerId}/domains/forwards/{fqdn}.
   */
  override async setDomainForwarding(
    domainName: string,
    forwards: DomainForward[],
    opts?: RequestOptions
  ): Promise<OperationResult> {
    try {
      const settable = settableForwards(forwards); // reject masked before any write
      const customerId = await this.resolveCustomerId(opts);
      const current = await this.getDomainForwarding(domainName, opts);
      const desiredHosts = new Set(settable.map(f => f.host || '@'));

      for (const existing of current) {
        if (!desiredHosts.has(existing.host)) {
          const fqdn = hostToFqdn(existing.host, domainName);
          await this.http.request({
            method: 'DELETE',
            path: this.forwardPath(customerId, fqdn),
            ...opts,
          });
        }
      }

      for (const f of settable) {
        const fqdn = hostToFqdn(f.host || '@', domainName);
        const body: GoDaddyForward = { type: GD_FORWARD_TYPE[f.type], url: f.url };
        await this.http.request({
          method: 'PUT',
          path: this.forwardPath(customerId, fqdn),
          body,
          ...opts,
        });
      }
      return { success: true, message: 'Domain forwarding updated successfully' };
    } catch (error) {
      return failedResult(error);
    }
  }

  // the v2 customer-scoped forwarding resource path for a given fqdn
  private forwardPath(customerId: string, fqdn: string): string {
    return `/v2/customers/${encodeURIComponent(customerId)}/domains/forwards/${encodeURIComponent(fqdn)}`;
  }

  // the v2 customer-scoped path for a domain
  private domainPathV2(customerId: string, domainName: string): string {
    return `/v2/customers/${encodeURIComponent(customerId)}/domains/${encodeURIComponent(domainName)}`;
  }

  /**
   * The domain's outbound transfer, from its v1 status: GoDaddy moves a domain
   * to PENDING_TRANSFER_OUT as soon as another registrar asks for it, to
   * PENDING_TRANSFER_OUT_ACK or _NACK once it's answered, and to
   * TRANSFERRED_OUT when it leaves (seen live 2026-11-03, the move taking a
   * minute after the accept). The v2 action list is no source for this: it
   * logs requests made through the v2 API, and had no TRANSFER_OUT while one
   * was pending. Null when no transfer out is under way, or the domain is no
   * longer in the account. GoDaddy reports no date for the request it can be
   * trusted with (`transferAwayEligibleAt` came back in Arizona time marked as
   * UTC); left alone, it releases the domain within seven days.
   */
  override async getTransferOut(
    domainName: string,
    opts?: RequestOptions
  ): Promise<TransferOut | null> {
    let d: GoDaddyDomain;
    try {
      d = await this.getDomainV1(domainName, opts);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
    const rawStatus = d.status ?? '';
    const status = transferOutStatus(rawStatus);
    if (!status) return null;
    return { status, rawStatus, requestedDate: null, expirationDate: null, completedDate: null };
  }

  /**
   * Approves the pending outbound transfer, releasing the domain now
   * (POST .../transferOutAccept → 202). GoDaddy answers 409 when none is
   * pending.
   */
  override async approveTransferOut(
    domainName: string,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    return this.answerTransferOut(domainName, 'transferOutAccept', 'approved', opts);
  }

  // Rejects the pending outbound transfer (POST .../transferOutReject, with no
  // reason); the domain stays in the account.
  override async rejectTransferOut(
    domainName: string,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    return this.answerTransferOut(domainName, 'transferOutReject', 'rejected', opts);
  }

  private async answerTransferOut(
    domainName: string,
    action: 'transferOutAccept' | 'transferOutReject',
    answer: string,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    let customerId: string;
    try {
      customerId = await this.resolveCustomerId(opts);
    } catch (error) {
      return failedResult(error);
    }
    const path = this.domainPathV2(customerId, domainName);
    const sentAt = Date.now();
    const sent = await this.mutate(
      { method: 'POST', path: `${path}/${action}` },
      `Transfer of ${domainName} ${answer}`,
      opts
    );
    if (!sent.success) return sent;
    // A 202: GoDaddy runs the answer as an action, so wait for it to finish.
    const type = action === 'transferOutAccept' ? 'TRANSFER_OUT_ACCEPT' : 'TRANSFER_OUT_REJECT';
    const done = await this.pollAction(path, type, sentAt, opts);
    const status = (done?.status ?? '').toUpperCase();
    if (status === 'SUCCESS') return sent;
    if (status === 'FAILED' || status === 'CANCELLED') {
      const why = done?.reason?.message ?? done?.reason?.code;
      return {
        success: false,
        message: `GoDaddy didn't complete the transfer of ${domainName}: its ${type} action ${status.toLowerCase()}${why ? ` (${why})` : ''}`,
      };
    }
    return {
      success: true,
      pending: true,
      message: `Transfer of ${domainName} ${answer}; GoDaddy is still processing it`,
    };
  }

  /**
   * Poll the v2 action this client just started, via GET .../actions/{type}
   * (which answers with the latest of that type, or `{}` when there is none),
   * until it reaches a terminal status. An action created before `since` is an
   * earlier one, so it's waited past. Undefined when it hasn't finished within
   * the budget, or polling fails: the request itself was accepted.
   */
  private async pollAction(
    path: string,
    type: string,
    since: number,
    opts?: RequestOptions,
    attempts = 10,
    delayMs = 1500
  ): Promise<GoDaddyAction | undefined> {
    // allow for the two clocks disagreeing
    const earliest = since - 60_000;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      let a: GoDaddyAction;
      try {
        a = await this.http.request<GoDaddyAction>({ path: `${path}/actions/${type}`, ...opts });
      } catch {
        return undefined;
      }
      if ((parseDate(a?.createdAt)?.getTime() ?? 0) < earliest) continue;
      if (/^(SUCCESS|FAILED|CANCELLED)$/i.test(a.status ?? '')) return a;
    }
    return undefined;
  }

  /**
   * Transfer authorization (EPP) code. GoDaddy exposes it as the `authCode`
   * field on the v1 domain-detail response; transfers were never moved to v3,
   * so this always reads from v1 regardless of the `useV3` routing. Returned
   * synchronously in the body — not email-only. The domain generally needs to
   * be unlocked and out of the 60-day post-registration/transfer lock for the
   * code to be usable for an outbound transfer.
   */
  override async getAuthCode(domainName: string, opts?: RequestOptions): Promise<string> {
    const d = await this.http.request<GoDaddyDomain>({
      path: `/v1/domains/${encodeURIComponent(domainName)}`,
      ...opts,
    });
    return d.authCode ?? '';
  }

  // map a v1 GoDaddy domain payload to the normalized Domain shape
  private toDomain(d: GoDaddyDomain): Domain {
    return createDomain({
      domainName: d.domain,
      registrar: this.name,
      status: d.status,
      createdDate: d.createdAt,
      expirationDate: d.expires,
      renewalDate: d.renewDeadline,
      autoRenew: d.renewAuto ?? false,
      locked: d.locked ?? false,
      privacy: isPrivate(d),
      nameservers: d.nameServers ?? [],
    });
  }

  // map a v3 GoDaddy domain payload to the normalized Domain shape. v3 renames
  // several fields (transferLock → locked, renewBy → renewalDate, expiresAt →
  // expirationDate).
  private toDomainV3(d: GdV3Domain): Domain {
    return createDomain({
      domainName: d.domain,
      registrar: this.name,
      status: d.status,
      createdDate: d.createdAt,
      expirationDate: d.expiresAt,
      renewalDate: d.renewBy,
      autoRenew: d.autoRenew ?? false,
      locked: d.transferLock ?? false,
      privacy: d.privacy ?? false,
      nameservers: d.nameServers ?? [],
    });
  }

  private async mutate(
    req: { method: string; path: string; body?: unknown; headers?: Record<string, string> },
    successMessage: string,
    opts?: RequestOptions
  ): Promise<OperationResult> {
    try {
      await this.http.request({ ...req, ...opts });
      return { success: true, message: successMessage };
    } catch (error) {
      return failedResult(error);
    }
  }
}

// Whether a v1 domain's contact details are hidden in WHOIS: Domain Privacy is
// attached and its level isn't Off. (Limited, which shows only the
// organization, state and country, still counts as private.)
function isPrivate(d: GoDaddyDomain): boolean {
  return (d.privacy ?? false) && !d.exposeWhois;
}

// A domain name as a lowercase ASCII hostname, to match v1 names (which come
// back in Unicode for IDNs) against v3's punycode ones.
function asciiName(name: string): string {
  try {
    return new URL(`http://${name}`).hostname;
  } catch {
    return name.toLowerCase();
  }
}

// --- transfer-out mapping ---

// GoDaddy's v1 domain status → where its outbound transfer stands, or null
// when none is under way. The other PENDING_TRANSFER_OUT statuses GoDaddy
// lists (_PREMIUM, _UNDERAGE, _VALIDATION) are still waiting on an answer.
function transferOutStatus(status: string): TransferOutStatus | null {
  const s = status.toUpperCase();
  if (s === 'TRANSFERRED_OUT') return 'completed';
  if (s === 'PENDING_TRANSFER_OUT_ACK') return 'approved';
  if (s === 'PENDING_TRANSFER_OUT_NACK') return 'rejected';
  if (s.startsWith('PENDING_TRANSFER_OUT')) return 'pending';
  return null;
}

// --- contact mapping between GoDaddy's shape and the normalized Contact ---

function fromGoDaddyContact(c: GoDaddyContact | undefined): Contact | undefined {
  if (!c) return undefined;
  const a = c.addressMailing ?? {};
  return {
    firstName: c.nameFirst ?? '',
    lastName: c.nameLast ?? '',
    organization: c.organization,
    email: c.email ?? '',
    phone: c.phone ?? '',
    fax: c.fax,
    address1: a.address1 ?? '',
    address2: a.address2,
    city: a.city ?? '',
    state: a.state,
    postalCode: a.postalCode ?? '',
    country: a.country ?? '',
  };
}

function toGoDaddyContact(c: Contact): GoDaddyContact {
  return {
    nameFirst: c.firstName,
    nameLast: c.lastName,
    organization: c.organization,
    email: c.email,
    phone: c.phone,
    fax: c.fax,
    addressMailing: {
      address1: c.address1,
      address2: c.address2,
      city: c.city,
      state: c.state ?? '',
      postalCode: c.postalCode,
      country: c.country,
    },
  };
}

// resolve a forwarding host relative to the apex into a full fqdn, and back.
// "@" (or "") denotes the apex domain itself.
function hostToFqdn(host: string, domain: string): string {
  return !host || host === '@' ? domain : `${host}.${domain}`;
}
function fqdnToHost(fqdn: string, domain: string): string {
  if (fqdn === domain) return '@';
  const suffix = `.${domain}`;
  return fqdn.endsWith(suffix) ? fqdn.slice(0, -suffix.length) : fqdn;
}

function quoteDomain(input: string): string {
  const name = input.trim().replace(/\.$/, '');
  if (/^[\p{L}\p{M}\p{N}.-]+$/u.test(name)) {
    try {
      const ascii = new URL('https://' + name).hostname;
      if (
        ascii.length <= 253 &&
        ascii.includes('.') &&
        !/\.\d+$/.test(ascii) &&
        ascii.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      )
        return ascii;
    } catch {
      /* no raw URL in errors */
    }
  }
  throw new ConfigurationError('Invalid domain for GoDaddy renewal quote');
}

async function quoteErrorDetails(response: Response) {
  const id = response.headers.get('x-request-id');
  const requestId = id && /^[a-z0-9-]{1,64}$/i.test(id) ? id : undefined;
  const code = (v: unknown) =>
    typeof v === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(v) ? v : undefined;
  try {
    const data = (await response.json()) as {
      code?: string;
      issue?: string;
      fields?: { issue?: string }[];
    };
    return {
      requestId,
      providerCode: code(data.code),
      issue: code(data.fields?.[0]?.issue ?? data.issue),
    };
  } catch {
    return { requestId };
  }
}

// --- v3 helpers ------------------------------------------------------------

// Pick the pricing term to report — prefer the 1-year term, else the first.
function pickTerm(prices?: GdV3TermPrice[]): GdV3TermPrice | undefined {
  if (!prices || prices.length === 0) return undefined;
  return prices.find(p => p.period === 1) ?? prices[0];
}

// Classify a v3 availability `inventory` value. Standard registry names report
// "REGISTRY" (or "STANDARD"); premium/aftermarket names report a PREMIUM-type
// value. Undefined when the field is absent.
function isPremiumInventory(inventory?: string): boolean | undefined {
  if (inventory == null) return undefined;
  return /PREMIUM/i.test(inventory);
}

// Intl.NumberFormat accepts arbitrary three-letter codes and defaults unknown
// codes to two decimals. Require a known currency before asking for its scale.
const currencies = new Set(Intl.supportedValuesOf('currency'));

function moneyToMajor(m?: GdV3Money): number | undefined {
  if (m == null) return undefined;
  const { currencyCode, value } = m;
  if (
    !currencyCode ||
    !currencies.has(currencyCode) ||
    value == null ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new ParsingError('Invalid GoDaddy money');
  }
  const digits = new Intl.NumberFormat('en', {
    style: 'currency',
    currency: currencyCode,
  }).resolvedOptions().maximumFractionDigits;
  if (digits == null) throw new ParsingError('Unknown GoDaddy currency scale');
  return value / 10 ** digits;
}

// map a v3 DNS record to the normalized DnsRecord shape
function fromV3Record(r: GdV3DnsRecord): DnsRecord {
  return {
    type: r.type,
    name: r.name,
    value: r.data,
    ttl: r.ttl,
    priority: r.priority,
    weight: r.weight,
    port: r.port,
  };
}

// map a normalized DnsRecord to a v3 record body. GoDaddy requires a minimum
// TTL of 600s, so records without an explicit TTL default to 3600.
function toV3Record(r: DnsRecord): GdV3DnsRecord {
  const out: GdV3DnsRecord = {
    type: r.type.toUpperCase(),
    name: r.name || '@',
    data: r.value,
    ttl: r.ttl ?? 3600,
  };
  if (r.priority != null) out.priority = r.priority;
  if (r.weight != null) out.weight = r.weight;
  if (r.port != null) out.port = r.port;
  return out;
}

// identity of a record for full-replace diffing: type + name + value, joined by
// a unit-separator (U+001F) that can't appear in a hostname or record value —
// avoids collisions without embedding a NUL (which would make the file binary).
function dnsKeyV3(r: GdV3DnsRecord): string {
  return `${r.type.toUpperCase()}\u001f${r.name || '@'}\u001f${r.data}`;
}

// whether two records that share a key differ in a mutable field (TTL/priority/
// weight/port), meaning the existing one should be PUT-updated
function dnsFieldsDiffer(a: GdV3DnsRecord, b: GdV3DnsRecord): boolean {
  return (
    (a.ttl ?? 3600) !== (b.ttl ?? 3600) ||
    (a.priority ?? null) !== (b.priority ?? null) ||
    (a.weight ?? null) !== (b.weight ?? null) ||
    (a.port ?? null) !== (b.port ?? null)
  );
}

// NOTE: v3 registration takes contacts from the account identity (the quote's
// `resolved.contactSource: "ACCOUNT"`) and rejects a `profile.contacts` block,
// so there is no v3 contact mapper — see `registerDomainV3`. v1 uses
// `toGoDaddyContact` above.
