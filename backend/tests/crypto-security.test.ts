import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index';
import { InMemoryIpLimiter } from '../src/services/rate-limit.service';
import {
  computeKeyFingerprint,
  constantTimeEqual,
  decryptAesGcm,
  encryptAesGcm,
  generatePrefixedKey,
  sha256Hex,
} from '../src/utils/crypto';
import { redactString, redactValue } from '../src/utils/redact';
import { validateExtraHeaders, validateProviderUrl } from '../src/utils/ssrf';
import { EncryptionService } from '../src/services/encryption.service';
import {
  createTestEnv,
  TEST_ADMIN_TOKEN,
  TEST_ENCRYPTION_KEY_V1,
  TEST_ENCRYPTION_KEY_V2,
} from './helpers/test-env';

describe('Security, Cryptography, SSRF & Boundary Protections', () => {
  it('encrypts/decrypts credentials with AES-256-GCM AAD, key rotation v1->v2, and fails on tampered AAD or IV', async () => {
    const aad = EncryptionService.buildAad('prov_1', 'cred_1');
    const secret = 'gsk_super_secret_key_value_12345';
    const ct = await encryptAesGcm(secret, TEST_ENCRYPTION_KEY_V1, aad, 1);

    expect(ct.startsWith('v1.')).toBe(true);
    expect(ct).not.toContain(secret);

    const keyMap = new Map([
      [1, TEST_ENCRYPTION_KEY_V1],
      [2, TEST_ENCRYPTION_KEY_V2],
    ]);
    await expect(decryptAesGcm(ct, keyMap, aad)).resolves.toBe(secret);

    // Wrong AAD fails safely without plaintext
    await expect(
      decryptAesGcm(ct, keyMap, EncryptionService.buildAad('prov_2', 'cred_1')),
    ).rejects.toThrow();

    // Tampered IV fails safely
    const parts = ct.split('.');
    parts[1] = btoa('wrongiv12345');
    await expect(decryptAesGcm(parts.join('.'), keyMap, aad)).rejects.toThrow();

    // Missing key version fails safely
    await expect(
      decryptAesGcm(ct, new Map([[2, TEST_ENCRYPTION_KEY_V2]]), aad),
    ).rejects.toThrow();

    // Re-encryption using active v2 works while v1 remains readable
    const ctV2 = await encryptAesGcm(secret, TEST_ENCRYPTION_KEY_V2, aad, 2);
    expect(ctV2.startsWith('v2.')).toBe(true);
    await expect(decryptAesGcm(ctV2, keyMap, aad)).resolves.toBe(secret);
  });

  it('computes safe non-reversible fingerprints, constant-time comparisons, and redacted logs', async () => {
    const fp = await computeKeyFingerprint('sk-or-v1-supersecret9876');
    expect(fp).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(fp).not.toContain('supersecret');

    expect(constantTimeEqual('abc123', 'abc123')).toBe(true);
    expect(constantTimeEqual('abc123', 'abc124')).toBe(false);
    expect(constantTimeEqual('abc123', 'abc1234')).toBe(false);

    const rn = generatePrefixedKey('rn_');
    const rna = generatePrefixedKey('rna_');
    expect(rn.startsWith('rn_')).toBe(true);
    expect(rna.startsWith('rna_')).toBe(true);
    expect(rn.length).toBeGreaterThanOrEqual(40);

    const msg =
      'Failed Bearer sk-secret-token-abcde and rn_clientkey_12345678 and AIzaFakeKey9876543';
    const red = redactString(msg);
    expect(red).not.toContain('sk-secret-token-abcde');
    expect(red).not.toContain('rn_clientkey_12345678');
    expect(red).not.toContain('AIzaFakeKey9876543');

    const objRed = redactValue({
      authorization: 'Bearer secret',
      'X-API-Key': 'abc',
      nested: { encrypted_secret: 'v1.xxx', ok: 'visible' },
    }) as Record<string, unknown>;
    expect(objRed.authorization).toBe('[REDACTED]');
    expect(objRed['X-API-Key']).toBe('[REDACTED]');
    expect((objRed.nested as Record<string, unknown>).encrypted_secret).toBe('[REDACTED]');
    expect((objRed.nested as Record<string, unknown>).ok).toBe('visible');
  });

  it('blocks SSRF targets, credentials in URLs, private/metadata IPs, http in prod, and forbidden headers', () => {
    const prodOpts = { environment: 'production' };
    expect(() => validateProviderUrl('http://api.openai.com/v1', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://user:pass@api.openai.com/v1', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://127.0.0.1/v1', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://169.254.169.254/latest', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://10.0.0.1/v1', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://172.16.0.5/v1', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://192.168.1.10/v1', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://metadata.google.internal', prodOpts)).toThrow();
    expect(() => validateProviderUrl('https://localhost:8080/v1', prodOpts)).toThrow();

    // Non-empty allowlist restriction
    expect(() =>
      validateProviderUrl('https://api.groq.com/openai/v1', {
        environment: 'production',
        hostAllowlist: ['openrouter.ai'],
      }),
    ).toThrow();
    expect(() =>
      validateProviderUrl('https://openrouter.ai/api/v1', {
        environment: 'production',
        hostAllowlist: ['openrouter.ai'],
      }),
    ).not.toThrow();

    // Blocked headers
    expect(() => validateExtraHeaders({ Authorization: 'Bearer nope' })).toThrow();
    expect(() => validateExtraHeaders({ Host: 'evil.example.com' })).toThrow();
    expect(() => validateExtraHeaders({ 'X-Forwarded-For': '1.2.3.4' })).toThrow();
    expect(() => validateExtraHeaders({ 'X-Custom-Title': 'RelayNest' })).not.toThrow();
  });

  it('enforces rn_ vs rna_ token isolation, deny-by-default CORS, and pre-parse 413 body guards', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(200) });

    // Create a real gateway key rn_ in D1
    const gwToken = generatePrefixedKey('rn_');
    const gwHash = await sha256Hex(gwToken);
    await bundle.db
      .prepare(
        `INSERT INTO gateway_clients (id, label, key_hash, key_prefix, key_last4, enabled, created_at)
         VALUES ('key_test', 'mobile', ?, ?, ?, 1, ?)`,
      )
      .bind(gwHash, gwToken.slice(0, 7), gwToken.slice(-4), Date.now())
      .run();

    // Gateway key rejected on Admin API
    const adminWithGw = await app.request(
      '/admin/v1/session',
      { headers: { authorization: `Bearer ${gwToken}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(adminWithGw.status).toBe(401);

    // Admin token rejected on Gateway API
    const gwWithAdmin = await app.request(
      '/v1/models',
      { headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` } },
      bundle.env,
      bundle.ctx,
    );
    expect(gwWithAdmin.status).toBe(401);

    // OPTIONS preflight denied cleanly without wildcard CORS headers
    const corsRes = await app.request(
      '/v1/chat/completions',
      { method: 'OPTIONS', headers: { Origin: 'https://evil.example.com' } },
      bundle.env,
      bundle.ctx,
    );
    expect(corsRes.status).toBe(403);
    expect(corsRes.headers.get('access-control-allow-origin')).toBeNull();

    // Admin pre-parse 413 guard (> 256 KiB default)
    const oversizedAdmin = JSON.stringify({
      name: 'test',
      padding: 'x'.repeat(270 * 1024),
    });
    const admin413 = await app.request(
      '/admin/v1/providers',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: oversizedAdmin,
      },
      bundle.env,
      bundle.ctx,
    );
    expect(admin413.status).toBe(413);
    const adminErr = (await admin413.json()) as { error: { code: string } };
    expect(adminErr.error.code).toBe('payload_too_large');

    // Gateway pre-parse 413 guard (configured 1024 byte limit for quick test) + still records gateway_requests
    await bundle.db
      .prepare("UPDATE settings SET value_json = '1024' WHERE key = 'gateway.body_limit_bytes'")
      .run();

    const gw413 = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${gwToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'a'.repeat(2048) }],
        }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(gw413.status).toBe(413);
    const gw413Row = await bundle.db
      .prepare('SELECT status, http_status, attempts, error_code FROM gateway_requests ORDER BY created_at DESC LIMIT 1')
      .first<Record<string, unknown>>();
    expect(gw413Row).toMatchObject({
      status: 'client_error',
      http_status: 413,
      attempts: 0,
      error_code: 'payload_too_large',
    });
  });

  it('rejects wrong AES keys, invalid IV lengths, modified auth tags, corrupted ciphertext, non-JSON Content-Type, and backup SSRF allowlist bypass', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(200) });

    const aad = EncryptionService.buildAad('prov_sec', 'cred_sec');
    const ct = await encryptAesGcm('sk_live_dummy_secret', TEST_ENCRYPTION_KEY_V1, aad, 1);
    const [ver, ivB64, bodyB64] = ct.split('.');

    // Wrong key of valid 32-byte length fails decryption
    await expect(
      decryptAesGcm(ct, new Map([[1, TEST_ENCRYPTION_KEY_V2]]), aad),
    ).rejects.toThrow();

    // Non-12-byte IV (e.g. 16 bytes) is rejected strictly
    const badIv16 = btoa('1234567890123456').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    await expect(
      decryptAesGcm(`${ver}.${badIv16}.${bodyB64}`, new Map([[1, TEST_ENCRYPTION_KEY_V1]]), aad),
    ).rejects.toThrow();

    // Modified auth tag (flip character in tail of ciphertext+tag) fails safely
    const lastChar = bodyB64!.slice(-1) === 'A' ? 'B' : 'A';
    const tamperedTag = `${bodyB64!.slice(0, -1)}${lastChar}`;
    await expect(
      decryptAesGcm(`${ver}.${ivB64}.${tamperedTag}`, new Map([[1, TEST_ENCRYPTION_KEY_V1]]), aad),
    ).rejects.toThrow();

    // Corrupted/truncated ciphertext fails safely
    await expect(
      decryptAesGcm(`${ver}.${ivB64}.YWJj`, new Map([[1, TEST_ENCRYPTION_KEY_V1]]), aad),
    ).rejects.toThrow();

    // Rejects non-JSON Content-Type cleanly with 400
    const badCtRes = await app.request(
      '/admin/v1/providers',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'text/plain',
        },
        body: '{"name":"x"}',
      },
      bundle.env,
      bundle.ctx,
    );
    expect(badCtRes.status).toBe(400);

    // Backup import enforces security.provider_host_allowlist and dry_run FK validation
    await bundle.db
      .prepare("UPDATE settings SET value_json = '[\"openrouter.ai\"]' WHERE key = 'security.provider_host_allowlist'")
      .run();

    const ssrfBackupRes = await app.request(
      '/admin/v1/backup/import?dry_run=false',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schema_version: 1,
          providers: [
            {
              id: 'p_evil',
              name: 'Evil',
              base_url: 'https://unapproved.example.com/v1',
              adapter_type: 'openai_compatible',
              auth_type: 'bearer',
              enabled: 1,
              priority: 10,
              timeout_ms: 5000,
              fallback_enabled: 1,
            },
          ],
        }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(ssrfBackupRes.status).toBe(422);

    const badFkDryRun = await app.request(
      '/admin/v1/backup/import?dry_run=true',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schema_version: 1,
          models: [
            {
              id: 'm_orphan',
              provider_id: 'missing_provider',
              group_id: 'missing_group',
              upstream_model_id: 'x',
              display_name: 'Orphan',
              cost_class: 'free',
              enabled: 1,
              capabilities_json: '{"text_chat":true,"streaming":false,"params":{}}',
            },
          ],
        }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(badFkDryRun.status).toBe(422);
  });

  it('enforces provider_host_allowlist SSRF guard in ModelService.testAvailability and audits schema_version=2 on backup export', async () => {
    const bundle = await createTestEnv();
    const app = createApp({ preAuthLimiter: new InMemoryIpLimiter(200) });

    const pRes = await app.request(
      '/admin/v1/providers',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'OpenRouter Test',
          base_url: 'https://openrouter.ai/api/v1',
          adapter_type: 'openai_compatible',
          auth_type: 'bearer',
        }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(pRes.status).toBe(201);
    const providerId = String(((await pRes.json()) as { data: { id: string } }).data.id);

    const gRes = await app.request(
      '/admin/v1/groups',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          public_id: 'fast-test',
          display_name: 'Fast Test',
        }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(gRes.status).toBe(201);
    const groupId = String(((await gRes.json()) as { data: { id: string } }).data.id);

    const aRes = await app.request(
      `/admin/v1/providers/${providerId}/accounts`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ label: 'Primary' }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(aRes.status).toBe(201);
    const accountId = String(((await aRes.json()) as { data: { id: string } }).data.id);

    const cRes = await app.request(
      `/admin/v1/accounts/${accountId}/credentials`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ label: 'Key 1', secret: 'sk_test_secret_value_1' }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(cRes.status).toBe(201);

    const mRes = await app.request(
      '/admin/v1/models',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          provider_id: providerId,
          group_id: groupId,
          upstream_model_id: 'gpt-4o-mini',
          display_name: 'GPT-4o Mini',
          cost_class: 'free',
        }),
      },
      bundle.env,
      bundle.ctx,
    );
    expect(mRes.status).toBe(201);
    const modelId = String(((await mRes.json()) as { data: { id: string } }).data.id);

    // Restrict allowlist to a different host after provider creation so testAvailability must block
    await bundle.db
      .prepare("UPDATE settings SET value_json = '[\"api.groq.com\"]' WHERE key = 'security.provider_host_allowlist'")
      .run();

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const testRes = await app.request(
        `/admin/v1/models/${modelId}/test`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
        },
        bundle.env,
        bundle.ctx,
      );
      expect(testRes.status).toBe(422);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    // Export backup and confirm audit_events records schema_version=2 (matching exported.schema_version)
    const expRes = await app.request(
      '/admin/v1/backup/export',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      },
      bundle.env,
      bundle.ctx,
    );
    expect(expRes.status).toBe(200);
    const expBody = (await expRes.json()) as { data: { schema_version: number } };
    expect(expBody.data.schema_version).toBe(2);

    const auditRow = await bundle.db
      .prepare("SELECT safe_metadata_json FROM audit_events WHERE action = 'backup.export' ORDER BY created_at DESC LIMIT 1")
      .first<{ safe_metadata_json: string }>();
    expect(auditRow).toBeTruthy();
    expect(JSON.parse(auditRow!.safe_metadata_json)).toMatchObject({ schema_version: 2 });
  });
});
