Public certificates for the syslog channel tests, valid from 2025 until 2125. Their private keys do not exist any more.

- `ca.pem`: test root CA (O=TenuVault Tests, CN=TenuVault Test Syslog CA).
- `server.pem`: signed by it for collector.test, to check that a certificate that is not a CA is refused.

The TLS tests make their own certificates with openssl (`test/syslog-certificates.ts`). The repository ignores `*.pem`, so these two were added with `git add -f`.
