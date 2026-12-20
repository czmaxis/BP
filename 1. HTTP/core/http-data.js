/**
 * Sdílená testovací data a aplikační logika pro Kategorii 1: Výkon HTTP serveru (01-http).
 *
 * Zajišťuje 100% identickou aplikační logiku napříč Node.js, Deno a Bun:
 * 1. GET /plaintext : Konstantní text "Hello, World!"
 * 2. GET /json      : Dynamická serializace (JSON.stringify) polymorfního pole 50 uživatelských záznamů
 * 3. POST /echo     : Parsování (JSON.parse), validace, obohacení o "processed": true a serializace (JSON.stringify)
 */

import { consumeBlackhole } from "./stats.js";

export const PLAINTEXT_BODY = "Hello, World!";

const ROLES = ["admin", "developer", "analyst", "manager", "auditor"];
const CITIES = ["Praha", "Brno", "Ostrava", "Plzeň", "Olomouc", "Liberec"];
const COUNTRIES = ["CZ", "SK", "DE", "AT", "PL"];
const TIERS = ["bronze", "silver", "gold", "platinum"];
const TAG_POOL = [
  "javascript",
  "typescript",
  "nodejs",
  "deno",
  "bun",
  "benchmark",
  "http",
  "io",
  "performance",
  "v8",
  "jsc",
];
const AUDIT_SCOPES = ["users:read", "billing:write", "logs:export", "keys:rotate", "policy:edit"];
const API_ENDPOINTS = ["/v1/orders", "/v1/metrics", "/v1/events", "/v1/webhooks", "/v1/health"];

/**
 * Deterministický 32bitový pseudonáhodný generátor (Mulberry32).
 * Zajišťuje bitově identickou datovou sadu napříč Node.js, Deno a Bun.
 *
 * @param {number} [seed=0x20260101]
 * @returns {() => number}
 */
export function createSeededPrng(seed = 0x20260101) {
  let state = seed >>> 0;
  return function nextUint32() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/**
 * Deterministicky vygeneruje skutečně polymorfní sadu 50 uživatelských záznamů
 * ve 4 odlišných tvarech objektů (Hidden Classes / Shapes):
 *   0: customer        – zákaznický profil s doručovací adresou a preferencemi
 *   1: admin           – administrátorský účet s bezpečnostními oprávněními a auditem
 *   2: service_account – strojový servisní účet s kvótami a povolenými endpointy
 *   3: contractor      – externí dodavatel se smluvním oknem a hodinovou sazbou
 *
 * Obsahuje celá čísla, dyadické IEEE-754 desetinné hodnoty (k / 16), řetězce,
 * booleany, vnořené objekty, pole různé délky i hodnoty null.
 *
 * @param {number} [count=50]
 * @returns {Array<object>}
 */
export function createUsersDataset(count = 50) {
  const prng = createSeededPrng(0x20260101);

  return Array.from({ length: count }, (_, idx) => {
    const id = idx + 1;
    const shapeType = idx & 3;
    const isActive = (prng() & 3) !== 0;
    const role = ROLES[prng() % ROLES.length];
    const city = CITIES[prng() % CITIES.length];
    const score = ((prng() % 1600) + 16) / 16; // Dyadický zlomek (k / 16) – bitově exaktní IEEE-754
    const uuid = `usr-2026-${String(id).padStart(4, "0")}-${(prng() >>> 0).toString(16).padStart(8, "0")}`;

    if (shapeType === 0) {
      // Tvar 1: Zákaznický účet (customer)
      return {
        kind: "customer",
        id,
        uuid,
        username: `cust_${id}_${role}`,
        email: `customer.${id}@benchmark-bp.cz`,
        isActive,
        score,
        loyaltyTier: TIERS[prng() % TIERS.length],
        tags: [
          TAG_POOL[prng() % TAG_POOL.length],
          TAG_POOL[prng() % TAG_POOL.length],
          ...(idx % 2 === 0 ? [TAG_POOL[prng() % TAG_POOL.length]] : []),
        ],
        shippingAddress: {
          city,
          zip: `${110 + (idx % 80)}00`,
          country: COUNTRIES[prng() % COUNTRIES.length],
        },
        preferences: {
          theme: idx % 2 === 0 ? "dark" : "light",
          notifications: isActive,
          newsletter: (prng() & 1) === 0,
        },
        lastLoginAt: isActive
          ? `2026-10-${String((idx % 28) + 1).padStart(2, "0")}T12:34:56.000Z`
          : null,
      };
    }

    if (shapeType === 1) {
      // Tvar 2: Administrátor (admin) – jiná sada i pořadí klíčů
      return {
        id,
        kind: "admin",
        uuid,
        username: `adm_${id}`,
        email: `admin.${id}@benchmark-bp.cz`,
        role: "admin",
        clearanceLevel: (prng() % 5) + 1,
        mfaEnabled: true,
        isActive,
        score,
        auditScopes: [
          AUDIT_SCOPES[prng() % AUDIT_SCOPES.length],
          AUDIT_SCOPES[prng() % AUDIT_SCOPES.length],
        ],
        securityProfile: {
          hardwareKey: (idx & 2) === 0,
          allowedCidrs: ["10.0.0.0/8", `192.168.${idx % 255}.0/24`],
          sessionTtlSec: 3600 + (idx % 4) * 900,
        },
      };
    }

    if (shapeType === 2) {
      // Tvar 3: Servisní účet (service_account) – strojová identita bez e-mailu a adresy
      return {
        kind: "service_account",
        serviceId: `svc-${String(id).padStart(4, "0")}`,
        id,
        uuid,
        role,
        isActive,
        score,
        rateLimitRps: ((prng() % 20) + 1) * 50,
        quotaMB: ((prng() % 32) + 1) * 256,
        endpoints: [
          API_ENDPOINTS[prng() % API_ENDPOINTS.length],
          API_ENDPOINTS[prng() % API_ENDPOINTS.length],
        ],
        tokenMeta: {
          issuer: "benchmark-auth",
          rotatesInDays: 7 + (idx % 24),
          revoked: !isActive,
        },
      };
    }

    // Tvar 4: Externí dodavatel (contractor)
    return {
      id,
      uuid,
      kind: "contractor",
      username: `ext_${id}_${role}`,
      email: `contractor.${id}@partner-bp.cz`,
      role,
      isActive,
      score,
      city,
      hourlyRateCzk: 800 + (prng() % 12) * 100,
      contractWindow: {
        start: "2026-01-01",
        end: `2026-${String((idx % 12) + 1).padStart(2, "0")}-28`,
        ndaSigned: true,
      },
      notes: (idx & 1) === 0 ? `External assignment #${id}` : null,
    };
  });
}

/**
 * Sdílená instance 50 polymorfních uživatelských záznamů pro endpoint GET /json.
 */
export const USERS_DATASET = createUsersDataset(50);

/**
 * Výchozí testovací JSON tělo odesílané klientem na endpoint POST /echo.
 */
export const ECHO_REQUEST_OBJECT = {
  requestId: "req-benchmark-01-http-echo",
  category: "01-http",
  action: "echo_validation_test",
  timestamp: 1761670000000,
  user: {
    id: 101,
    name: "Jan Novák",
    roles: ["benchmark", "tester"],
    active: true,
  },
  metrics: {
    attempt: 1,
    values: [12.5, 48.25, 99.125, 0.875],
    unit: "ms",
  },
  metadata: {
    source: "load-generator",
    nested: {
      level: 2,
      verified: true,
    },
  },
};

export const ECHO_REQUEST_BODY = JSON.stringify(ECHO_REQUEST_OBJECT);

/**
 * Serializuje pole 50 uživatelů pro endpoint GET /json a předá délku do Blackhole akumulátoru.
 *
 * @returns {string} JSON řetězec
 */
export function serializeUsersDataset() {
  const json = JSON.stringify(USERS_DATASET);
  consumeBlackhole(json.length);
  return json;
}

/**
 * Zpracuje příchozí textové tělo požadavku POST /echo:
 * 1. Provede JSON.parse()
 * 2. Validuje, že výsledkem je neprázdný JSON objekt
 * 3. Doplní vlastnost "processed": true
 * 4. Vrátí serializovaný JSON řetězec přes JSON.stringify()
 *
 * @param {string} rawBody
 * @returns {string}
 */
export function processEchoPayload(rawBody) {
  if (!rawBody || rawBody.length === 0) {
    throw new Error("Prázdné tělo požadavku POST /echo.");
  }

  const parsed = JSON.parse(rawBody);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Neplatný formát JSON těla: očekáván JSON objekt.");
  }

  parsed.processed = true;
  const serialized = JSON.stringify(parsed);
  consumeBlackhole(serialized.length);
  return serialized;
}

/**
 * Rychlá extrakce cesty (pathname) z URL bez režie alokace objektu `new URL()`
 * při každém požadavku. Funguje identicky pro relativní cestu v Node.js ("/plaintext")
 * i plnou URL v Deno/Bun ("http://127.0.0.1:3000/plaintext").
 *
 * @param {string} url
 * @returns {string}
 */
export function extractPathname(url) {
  if (!url) return "/";
  let start = 0;

  // Pokud nezačíná znakem '/' (kód 47), přeskočíme schéma a hostitele ("http://host:port")
  if (url.charCodeAt(0) !== 47) {
    const schemeIdx = url.indexOf("://");
    if (schemeIdx !== -1) {
      const slashIdx = url.indexOf("/", schemeIdx + 3);
      if (slashIdx === -1) return "/";
      start = slashIdx;
    }
  }

  const queryIdx = url.indexOf("?", start);
  if (queryIdx === -1) {
    return start === 0 ? url : url.slice(start);
  }
  return url.slice(start, queryIdx);
}
