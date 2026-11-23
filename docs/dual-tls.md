# Native public and private TLS

Use the normal single-certificate settings for existing installations. To serve
one public certificate and one private certificate on the same CH09-BRK listener,
configure both profiles:

```dotenv
# Existing Certbot integration, used for public DNS names.
SSL_CERT_DOMAIN=broker.example.com
BROKER_TLS_PUBLIC_NAMES=broker.example.com

# Solinges CA chain and key, mounted read-only in the container.
BROKER_TLS_PRIVATE_CERT_PATH=/run/ch09-private-tls/fullchain.pem
BROKER_TLS_PRIVATE_KEY_PATH=/run/ch09-private-tls/privkey.pem
BROKER_TLS_PRIVATE_NAMES=ges01,192.168.0.101
BROKER_TLS_PRIVATE_IPV4_CIDRS=192.168.0.0/24
```

- `SSL_CERT_PATH` and `SSL_KEY_PATH` can override the existing Certbot paths.
  Each configured name must be covered by its leaf's SAN. Supply the complete
  chains; private clients must trust Solinges CA.
- Exact public DNS SNI selects the public profile. Private DNS uses the private
  profile; IP clients without SNI receive it by default. Unknown SNI is rejected.
  HTTP Host must agree with SNI, and private requests require an allowed direct
  IPv4 peer; receiving the private certificate does not grant access.
- Plaintext serves only public Certbot HTTP-01 challenges in dual mode. Keep the
  Certbot webroot shared and port 80 reachable for HTTP-01. If either initial
  pair is missing, provision it and restart the broker to enable HTTPS. For
  renewal, the broker polls both pairs and keeps each last working context until
  its replacement can be loaded. Mount directories for atomic moves and Certbot
  symlinks, not individual certificate files.
- Browser authentication uses the actual connection certificate and does not use
  a single `BROKER_PUBLIC_ORIGIN` in dual mode. The broker does not trust incoming
  forwarding headers in this mode. Single-certificate behavior is unchanged.

The feature does not issue certificates, publish ports, or change an existing
deployment by itself.
