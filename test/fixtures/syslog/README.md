Throwaway certificates for the syslog over TLS tests, made once with openssl (EC P-256, valid from 2025 until 2125).
They protect nothing: the CA key was deleted after signing, and the server keys only serve a local test server.

- `ca.pem`: test root CA (O=TenuVault Tests, CN=TenuVault Test Syslog CA).
- `server.pem`, `server-key.pem`: signed by the test CA for collector.test, localhost, 127.0.0.1 and ::1.
- `untrusted.pem`, `untrusted-key.pem`: self-signed, for the untrusted certificate test.

The repository ignores `*.pem`, so these files were added with `git add -f`. Regenerate them with openssl 3.4 or later (for `-not_before`) if they ever need to change.
