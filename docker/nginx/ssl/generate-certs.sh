#!/bin/bash
# Generate self-signed SSL certificates for Sanctuary
# For production, replace these with real certificates from Let's Encrypt or your CA

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CERT_DIR="${SANCTUARY_SSL_DIR:-${SCRIPT_DIR}}"

# Certificate details
DOMAIN="${1:-localhost}"
DAYS=365

echo "Generating self-signed SSL certificate for: ${DOMAIN}"
mkdir -p "${CERT_DIR}"

# Preserve restrictive permissions if a private key already existed on disk.
EXISTING_PRIVKEY_MODE=""
if [ -f "${CERT_DIR}/privkey.pem" ]; then
  EXISTING_PRIVKEY_MODE="$(stat -c '%a' "${CERT_DIR}/privkey.pem" 2>/dev/null || stat -f '%Lp' "${CERT_DIR}/privkey.pem" 2>/dev/null || true)"
fi

# Generate private key and certificate
# Using 4096-bit RSA for stronger security (recommended for production)
openssl req -x509 -nodes -days ${DAYS} -newkey rsa:4096 \
  -keyout "${CERT_DIR}/privkey.pem" \
  -out "${CERT_DIR}/fullchain.pem" \
  -subj "/CN=${DOMAIN}/O=Sanctuary/C=US" \
  -addext "subjectAltName=DNS:${DOMAIN},DNS:*.${DOMAIN},IP:127.0.0.1,IP:::1"

if [ $? -eq 0 ]; then
  # Set permissions so Docker containers can read newly generated self-signed certs,
  # while never widening permissions on a pre-existing privkey.pem.
  chmod 644 "${CERT_DIR}/fullchain.pem"
  if [ -n "${EXISTING_PRIVKEY_MODE}" ]; then
    chmod "${EXISTING_PRIVKEY_MODE}" "${CERT_DIR}/privkey.pem"
  else
    chmod 644 "${CERT_DIR}/privkey.pem"
  fi

  echo "Certificates generated successfully:"
  echo "  - ${CERT_DIR}/fullchain.pem"
  echo "  - ${CERT_DIR}/privkey.pem"
  echo ""
  echo "Note: For local development, you may need to add the certificate to your browser's trusted store."
  echo "      Or use 'mkcert' for locally-trusted certificates: https://github.com/FiloSottile/mkcert"
else
  echo "Failed to generate certificates"
  exit 1
fi
