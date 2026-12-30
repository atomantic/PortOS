import { describe, it, expect } from 'vitest';
import { embeddedIPv4Candidates } from './ipv6EmbeddedV4.js';

describe('embeddedIPv4Candidates', () => {
  it('decodes unambiguous /96 and 6to4 IPv6 literals', () => {
    expect(embeddedIPv4Candidates('::ffff:169.254.169.254')).toEqual(['169.254.169.254']);
    expect(embeddedIPv4Candidates('::ffff:a9fe:a9fe')).toEqual(['169.254.169.254']);
    expect(embeddedIPv4Candidates('::169.254.169.254')).toEqual(['169.254.169.254']);
    expect(embeddedIPv4Candidates('::ffff:0:169.254.169.254')).toEqual(['169.254.169.254']);
    expect(embeddedIPv4Candidates('64:ff9b::169.254.169.254')).toEqual(['169.254.169.254']);
    expect(embeddedIPv4Candidates('2002:a9fe:a9fe::1')).toEqual(['169.254.169.254']);
  });

  it('decodes RFC 6052 /48, /56, /64, and /96 layouts under local-use NAT64 64:ff9b:1::/48', () => {
    // /48: prefix(48) | v4[0..1] | u=0 | v4[2..3] | suffix(40)
    expect(embeddedIPv4Candidates('64:ff9b:1:a9fe:a9:fe00::')).toContain('169.254.169.254');
    expect(embeddedIPv4Candidates('64:ff9b:1:a9fe:a9:fe01:2345:6789')).toContain('169.254.169.254');
    expect(embeddedIPv4Candidates('64:ff9b:1:6464:64:c800::')).toContain('100.100.100.200');

    // /56: prefix(56) | v4[0] | u=0 | v4[1..3] | suffix(32)
    expect(embeddedIPv4Candidates('64:ff9b:1:a9:fe:a9fe::')).toContain('169.254.169.254');
    expect(embeddedIPv4Candidates('64:ff9b:1:12a9:fe:a9fe::1')).toContain('169.254.169.254');
    expect(embeddedIPv4Candidates('64:ff9b:1:1264:64:64c8::')).toContain('100.100.100.200');

    // /64: prefix(64) | u=0 | v4[0..3] | suffix(24)
    expect(embeddedIPv4Candidates('64:ff9b:1:0:a9:fea9:fe00::')).toContain('169.254.169.254');
    expect(embeddedIPv4Candidates('64:ff9b:1:1234:a9:fea9:fe00:1')).toContain('169.254.169.254');
    expect(embeddedIPv4Candidates('64:ff9b:1:1234:64:6464:c800::')).toContain('100.100.100.200');

    // /96: prefix(96) | v4[0..3]
    expect(embeddedIPv4Candidates('64:ff9b:1::169.254.169.254')).toContain('169.254.169.254');
    expect(embeddedIPv4Candidates('64:ff9b:1:1234:5678:9abc:169.254.169.254')).toEqual(['169.254.169.254']);
    // Non-zero u octet (byte 8 = 0x56) invalidates /48, /56, /64; only /96 applies
    expect(embeddedIPv4Candidates('64:ff9b:1:1234:5678::93.184.216.34')).toEqual(['93.184.216.34']);
  });

  it('fails closed without throwing on zone-qualified and non-IPv6 inputs', () => {
    for (const input of [
      '::ffff:169.254.169.254%eth0',
      '64:ff9b::169.254.169.254%en0',
      '64:ff9b:1:a9fe:a9:fe00::%eth0',
      'fe80::1%lo0',
      '169.254.169.254',
      'localhost',
      '',
      null,
      undefined,
      '2606:4700:4700::1111',
    ]) {
      expect(embeddedIPv4Candidates(input), String(input)).toEqual([]);
    }
  });
});
