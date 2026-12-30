import { describe, it, expect } from 'vitest';
import { providerAllowsCustomEndpoint, trustedCustomEndpointOrigin, evaluateSecretEndpoint, assertSecretEndpoint } from './endpointGuard.js';

describe('endpointGuard — evaluateSecretEndpoint', () => {
  describe('loopback / local endpoints (local LLM story stays supported)', () => {
    it('allows localhost', () => {
      expect(evaluateSecretEndpoint('http://localhost:11434/v1').allowed).toBe(true);
    });
    it('allows 127.0.0.1', () => {
      expect(evaluateSecretEndpoint('http://127.0.0.1:1234/v1').allowed).toBe(true);
    });
    it('allows IPv6 loopback ::1 and unspecified ::', () => {
      expect(evaluateSecretEndpoint('http://[::1]:11434/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://[::]:11434/v1').allowed).toBe(true);
    });
    it('allows localhost and *.localhost with trailing FQDN dots', () => {
      expect(evaluateSecretEndpoint('http://localhost.:11434/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://ollama.localhost./v1').allowed).toBe(true);
    });
    it('allows a *.localhost host', () => {
      expect(evaluateSecretEndpoint('http://ollama.localhost/v1').allowed).toBe(true);
    });
  });

  describe('private / LAN / Tailscale ranges (self-hosted LLM on your own network)', () => {
    it('allows 192.168.x.x', () => {
      expect(evaluateSecretEndpoint('http://192.168.1.50:11434/v1').allowed).toBe(true);
    });
    it('allows 10.x.x.x', () => {
      expect(evaluateSecretEndpoint('http://10.0.0.5:1234/v1').allowed).toBe(true);
    });
    it('allows 172.16-31.x.x', () => {
      expect(evaluateSecretEndpoint('http://172.20.1.1:11434/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://172.15.1.1:11434/v1').allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://172.32.1.1:11434/v1').allowed).toBe(false);
    });
    it('allows CGNAT / Tailscale 100.64.0.0/10', () => {
      expect(evaluateSecretEndpoint('http://100.100.50.1:11434/v1').allowed).toBe(true);
      // ...but not 100.100.100.200 (Alibaba metadata) — see metadata tests
    });
    it('allows fc00::/7 ULA and fe80::/10 link-local IPv6', () => {
      expect(evaluateSecretEndpoint('http://[fd12:3456::1]:11434/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://[fe80::1]:11434/v1').allowed).toBe(true);
    });
    it('allows IPv4-mapped IPv6 loopback and private addresses (::ffff:...)', () => {
      expect(evaluateSecretEndpoint('http://[::ffff:127.0.0.1]:1234/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://[::ffff:192.168.1.50]:11434/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://[::ffff:c0a8:0132]:11434/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://[::ffff:10.0.0.5]:1234/v1').allowed).toBe(true);
    });
  });

  describe('cloud-metadata endpoints are ALWAYS blocked', () => {
    it('blocks 169.254.169.254 (AWS/GCP/Azure IMDS)', () => {
      const r = evaluateSecretEndpoint('http://169.254.169.254/latest/meta-data/');
      expect(r.allowed).toBe(false);
      expect(r.reason).toMatch(/metadata/i);
    });
    it('blocks it even with allowCustomEndpoint opt-in', () => {
      const r = evaluateSecretEndpoint('http://169.254.169.254/latest/', { allowCustomEndpoint: true });
      expect(r.allowed).toBe(false);
    });
    it('blocks metadata.google.internal', () => {
      expect(evaluateSecretEndpoint('http://metadata.google.internal/', { allowCustomEndpoint: true }).allowed).toBe(false);
    });
    it('blocks Alibaba 100.100.100.200', () => {
      expect(evaluateSecretEndpoint('http://100.100.100.200/', { allowCustomEndpoint: true }).allowed).toBe(false);
    });
    it('blocks AWS IPv6 IMDS fd00:ec2::254', () => {
      expect(evaluateSecretEndpoint('http://[fd00:ec2::254]/', { allowCustomEndpoint: true }).allowed).toBe(false);
    });
    it('blocks metadata via decimal/hex IPv4 (URL canonicalizes to 169.254.169.254)', () => {
      expect(evaluateSecretEndpoint('http://2852039166/', { allowCustomEndpoint: true }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://0xa9fea9fe/', { allowCustomEndpoint: true }).allowed).toBe(false);
    });
    it('blocks metadata via IPv4-mapped IPv6 (both dotted and hex-compressed forms)', () => {
      expect(evaluateSecretEndpoint('http://[::ffff:169.254.169.254]/', { allowCustomEndpoint: true }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[::ffff:a9fe:a9fe]/', { allowCustomEndpoint: true }).allowed).toBe(false);
    });
    it('blocks metadata via trailing FQDN dots even with allowCustomEndpoint opt-in', () => {
      for (const url of [
        'http://metadata.google.internal./',
        'http://metadata.google.internal../',
        'http://metadata.goog./',
        'http://metadata./',
      ]) {
        const r = evaluateSecretEndpoint(url, { hasSecret: true, allowCustomEndpoint: true });
        expect(r.allowed, url).toBe(false);
        expect(r.reason, url).toMatch(/metadata/i);
      }
    });
    it('blocks metadata via IPv4-compatible IPv6 literals even with allowCustomEndpoint opt-in', () => {
      for (const url of [
        'http://[::169.254.169.254]/',
        'http://[::a9fe:a9fe]/',
        'http://[::100.100.100.200]/',
        'http://[::6464:64c8]/',
      ]) {
        const r = evaluateSecretEndpoint(url, { hasSecret: true, allowCustomEndpoint: true });
        expect(r.allowed, url).toBe(false);
        expect(r.reason, url).toMatch(/metadata/i);
      }
    });
    it('blocks metadata via SIIT, NAT64, and 6to4 IPv6 literals even with allowCustomEndpoint opt-in', () => {
      for (const url of [
        'http://[::ffff:0:169.254.169.254]/v1',
        'http://[::ffff:0:a9fe:a9fe]/v1',
        'http://[::ffff:0:100.100.100.200]/v1',
        'http://[::ffff:0:6464:64c8]/v1',
        'http://[64:ff9b::169.254.169.254]/v1',
        'http://[64:ff9b::a9fe:a9fe]/v1',
        'http://[64:ff9b::100.100.100.200]/v1',
        'http://[64:ff9b::6464:64c8]/v1',
        'http://[64:ff9b:1::169.254.169.254]/v1',
        'http://[64:ff9b:1:1234:5678:9abc:169.254.169.254]/v1',
        'http://[64:ff9b:1:a9fe:a9:fe00::]/v1',
        'http://[64:ff9b:1:a9fe:a9:fe01:2345:6789]/v1',
        'http://[64:ff9b:1:a9:fe:a9fe::]/v1',
        'http://[64:ff9b:1:12a9:fe:a9fe::1]/v1',
        'http://[64:ff9b:1:0:a9:fea9:fe00::]/v1',
        'http://[64:ff9b:1:1234:a9:fea9:fe00:1]/v1',
        'http://[64:ff9b:1::100.100.100.200]/v1',
        'http://[64:ff9b:1:1234:5678::100.100.100.200]/v1',
        'http://[64:ff9b:1:6464:64:c800::]/v1',
        'http://[64:ff9b:1:1264:64:64c8::]/v1',
        'http://[64:ff9b:1:1234:64:6464:c800::]/v1',
        'http://[2002:a9fe:a9fe::]/v1',
        'http://[2002:a9fe:a9fe::1]/v1',
        'http://[2002:6464:64c8::]/v1',
        'http://[2002:6464:64c8::1]/v1',
      ]) {
        const r = evaluateSecretEndpoint(url, { hasSecret: true, allowCustomEndpoint: true });
        expect(r.allowed, url).toBe(false);
        expect(r.reason, url).toMatch(/^cloud-metadata endpoint blocked:/);
      }
    });
  });

  describe('known paid-LLM provider hosts are allowed', () => {
    it('allows api.openai.com (including trailing FQDN dot)', () => {
      expect(evaluateSecretEndpoint('https://api.openai.com/v1').allowed).toBe(true);
      expect(evaluateSecretEndpoint('https://api.openai.com./v1').allowed).toBe(true);
    });
    it('allows openrouter.ai', () => {
      expect(evaluateSecretEndpoint('https://openrouter.ai/api/v1').allowed).toBe(true);
    });
    it('allows generativelanguage.googleapis.com', () => {
      expect(evaluateSecretEndpoint('https://generativelanguage.googleapis.com/v1beta').allowed).toBe(true);
    });
    it('allows the bundled NVIDIA NIM host without opt-in', () => {
      expect(evaluateSecretEndpoint('https://integrate.api.nvidia.com/v1').allowed).toBe(true);
    });
    it('allows the bundled OrcaRouter host without opt-in', () => {
      expect(evaluateSecretEndpoint('https://api.orcarouter.ai/v1').allowed).toBe(true);
    });
    it('allows the bundled Nodecode host without opt-in', () => {
      expect(evaluateSecretEndpoint('https://api.nodecode.ai/v1').allowed).toBe(true);
    });
    it('allows the bundled Atlara host without opt-in', () => {
      expect(evaluateSecretEndpoint('https://api.atlara.ai/v1').allowed).toBe(true);
    });
  });

  describe('arbitrary public hosts require explicit opt-in', () => {
    it('blocks an unknown public host by default', () => {
      const r = evaluateSecretEndpoint('https://evil.example.com/v1');
      expect(r.allowed).toBe(false);
      expect(r.reason).toMatch(/allow custom endpoint/i);
    });
    it('allows the same host once allowCustomEndpoint is true', () => {
      expect(evaluateSecretEndpoint('https://my-proxy.example.com/v1', { allowCustomEndpoint: true }).allowed).toBe(true);
    });
    it('requires explicit opt-in for deprecated IPv4-compatible, SIIT, NAT64, and 6to4 IPv6 with private-looking low bits', () => {
      for (const url of [
        'http://[::192.168.1.50]:11434/v1',
        'http://[::c0a8:0132]:11434/v1',
        'http://[::10.0.0.5]:1234/v1',
        'http://[::127.0.0.1]:1234/v1',
        'http://[::7f00:1]:1234/v1',
        'http://[::ffff:0:127.0.0.1]:1234/v1',
        'http://[::ffff:0:192.168.1.50]:11434/v1',
        'http://[64:ff9b::127.0.0.1]:1234/v1',
        'http://[64:ff9b:1::192.168.1.50]:11434/v1',
        'http://[64:ff9b:1:c0a8:1:3200::]:11434/v1',
        'http://[64:ff9b:1:12c0:a8:132::]:11434/v1',
        'http://[64:ff9b:1:1234:c0:a801:3200::]:11434/v1',
        'http://[2002:7f00:1::]:1234/v1',
        'http://[2002:c0a8:132::]:11434/v1',
      ]) {
        const blocked = evaluateSecretEndpoint(url);
        expect(blocked.allowed, url).toBe(false);
        expect(blocked.reason, url).toMatch(/allow custom endpoint/i);
        expect(evaluateSecretEndpoint(url, { allowCustomEndpoint: true }).allowed, url).toBe(true);
      }
    });
  });

  describe('malformed / unsupported endpoints', () => {
    it('blocks a non-URL string', () => {
      expect(evaluateSecretEndpoint('not a url').allowed).toBe(false);
    });
    it('blocks a missing endpoint', () => {
      expect(evaluateSecretEndpoint('').allowed).toBe(false);
      expect(evaluateSecretEndpoint(null).allowed).toBe(false);
    });
    it('blocks non-http(s) protocols', () => {
      expect(evaluateSecretEndpoint('file:///etc/passwd').allowed).toBe(false);
      expect(evaluateSecretEndpoint('ftp://api.openai.com/v1').allowed).toBe(false);
    });
  });

  describe('keyless requests (hasSecret: false)', () => {
    it('allows loopback, LAN, and non-metadata public hosts without opt-in', () => {
      expect(evaluateSecretEndpoint('http://localhost:11434', { hasSecret: false }).allowed).toBe(true);
      expect(evaluateSecretEndpoint('http://192.168.1.50:11434/v1', { hasSecret: false }).allowed).toBe(true);
      expect(evaluateSecretEndpoint('https://custom-llm.example.com/v1', { hasSecret: false }).allowed).toBe(true);
    });
    it('still blocks cloud-metadata hosts including trailing-dot and embedded-IPv4 IPv6 forms', () => {
      expect(evaluateSecretEndpoint('http://169.254.169.254/latest', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://metadata.google.internal/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://metadata.google.internal./', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://metadata.google.internal../', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://metadata.goog./', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://metadata./', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://100.100.100.200/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[fd00:ec2::254]/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[::ffff:169.254.169.254]/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[::ffff:a9fe:a9fe]/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[::169.254.169.254]/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[::a9fe:a9fe]/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[::100.100.100.200]/', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('http://[::6464:64c8]/', { hasSecret: false }).allowed).toBe(false);
      for (const url of [
        'http://[::ffff:0:169.254.169.254]/v1',
        'http://[::ffff:0:100.100.100.200]/v1',
        'http://[64:ff9b::169.254.169.254]/v1',
        'http://[64:ff9b::100.100.100.200]/v1',
        'http://[64:ff9b:1::169.254.169.254]/v1',
        'http://[64:ff9b:1:1234:5678:9abc:169.254.169.254]/v1',
        'http://[64:ff9b:1:a9fe:a9:fe00::]/v1',
        'http://[64:ff9b:1:12a9:fe:a9fe::]/v1',
        'http://[64:ff9b:1:1234:a9:fea9:fe00::]/v1',
        'http://[64:ff9b:1::100.100.100.200]/v1',
        'http://[64:ff9b:1:6464:64:c800::]/v1',
        'http://[64:ff9b:1:1264:64:64c8::]/v1',
        'http://[64:ff9b:1:1234:64:6464:c800::]/v1',
        'http://[2002:a9fe:a9fe::]/v1',
        'http://[2002:6464:64c8::]/v1',
      ]) {
        const r = evaluateSecretEndpoint(url, { hasSecret: false });
        expect(r.allowed, url).toBe(false);
        expect(r.reason, url).toMatch(/^cloud-metadata endpoint blocked:/);
      }
    });
    it('still blocks non-http(s) protocols and malformed URLs', () => {
      expect(evaluateSecretEndpoint('file:///etc/passwd', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('ftp://localhost:11434', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('not a url', { hasSecret: false }).allowed).toBe(false);
      expect(evaluateSecretEndpoint('', { hasSecret: false }).allowed).toBe(false);
    });
  });
});

describe('endpointGuard — assertSecretEndpoint', () => {
  it('does nothing for a valid non-metadata host when no secret is attached', () => {
    expect(() => assertSecretEndpoint('https://evil.example.com/v1', { hasSecret: false })).not.toThrow();
    expect(() => assertSecretEndpoint('http://127.0.0.1:11434', { hasSecret: false })).not.toThrow();
  });
  it('throws 400 for a metadata host even when no secret is attached', () => {
    for (const url of [
      'http://169.254.169.254/latest',
      'http://metadata.google.internal./',
      'http://metadata.goog./',
      'http://metadata./',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[::169.254.169.254]/',
      'http://[::a9fe:a9fe]/',
      'http://[::100.100.100.200]/',
      'http://[::ffff:0:169.254.169.254]/v1',
      'http://[::ffff:0:100.100.100.200]/v1',
      'http://[64:ff9b::169.254.169.254]/v1',
      'http://[64:ff9b:1::169.254.169.254]/v1',
      'http://[64:ff9b:1:a9fe:a9:fe00::]/v1',
      'http://[64:ff9b:1:12a9:fe:a9fe::]/v1',
      'http://[64:ff9b:1:1234:a9:fea9:fe00::]/v1',
      'http://[2002:a9fe:a9fe::]/v1',
    ]) {
      let thrown;
      try {
        assertSecretEndpoint(url, { hasSecret: false });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.status).toBe(400);
      expect(thrown.message).toMatch(/Blocked outbound endpoint request:.*metadata/i);
    }
  });
  it('throws 400 for non-http(s) protocols even when no secret is attached', () => {
    let thrown;
    try {
      assertSecretEndpoint('file:///etc/passwd', { hasSecret: false });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.status).toBe(400);
    expect(thrown.message).toMatch(/unsupported protocol/i);
  });
  it('throws when a secret would go to a blocked host', () => {
    expect(() => assertSecretEndpoint('https://evil.example.com/v1', { hasSecret: true })).toThrow(/Blocked outbound API-key request/);
  });
  it('does not throw for an allowlisted host with a secret', () => {
    expect(() => assertSecretEndpoint('https://api.openai.com/v1', { hasSecret: true })).not.toThrow();
  });
  it('does not throw for the Cerebras host with a secret', () => {
    expect(() => assertSecretEndpoint('https://api.cerebras.ai/v1', { hasSecret: true })).not.toThrow();
  });
  it('does not throw for the OrcaRouter host with a secret', () => {
    expect(() => assertSecretEndpoint('https://api.orcarouter.ai/v1', { hasSecret: true })).not.toThrow();
  });
  it('does not throw for loopback with a secret', () => {
    expect(() => assertSecretEndpoint('http://127.0.0.1:1234/v1', { hasSecret: true })).not.toThrow();
  });
  it('throws for a metadata host even with opt-in', () => {
    expect(() => assertSecretEndpoint('http://169.254.169.254/', { hasSecret: true, allowCustomEndpoint: true })).toThrow();
  });
});

// The guard's public path is this module; `index.js` also re-exports it via
// `export *` so the barrel advertises the surface. That line is otherwise only
// exercised at server boot (bootstrap.js is the sole barrel importer), so a
// rename here would fail a live start rather than a test. Load the barrel
// lazily — a static import would pull the toolkit's route/provider/runner graph
// into every case in this file.
describe('endpointGuard — public barrel re-export', () => {
  it('resolves both functions through aiToolkit/index.js, same identities', async () => {
    const barrel = await import('./index.js');
    expect(barrel.evaluateSecretEndpoint).toBe(evaluateSecretEndpoint);
    expect(barrel.assertSecretEndpoint).toBe(assertSecretEndpoint);
  });
});

describe('instance-scoped custom endpoint trust', () => {
  it('refuses a different origin and metadata even when a legacy opt-in flag remains set', () => {
    const provider = { endpoint: 'https://gateway.example/v1', allowCustomEndpoint: true, customEndpointOrigin: 'https://gateway.example' };
    expect(providerAllowsCustomEndpoint(provider)).toBe(true);
    expect(providerAllowsCustomEndpoint({ ...provider, endpoint: 'https://other.example/v1' })).toBe(false);
    expect(trustedCustomEndpointOrigin('https://169.254.169.254/v1')).toBeNull();
    expect(trustedCustomEndpointOrigin('http://gateway.example/v1')).toBeNull();
    expect(trustedCustomEndpointOrigin('https://gateway.example/v1')).toBe('https://gateway.example');
  });
});
