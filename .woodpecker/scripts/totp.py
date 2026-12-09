#!/usr/bin/env python3
"""One-time password for npm's two-factor prompt, from the account's otpauth URI.

The URI (otpauth://totp/...?secret=BASE32&digits=6&period=30&algorithm=SHA1) arrives on stdin, from the
`npm_totp_uri` secret, and the code goes to stdout: `printf '%s' "$NPM_TOTP_URI" | python3 totp.py`.
The secret is never echoed and never in argv. `--at <unix seconds>` computes the code for another time, so
the RFC 6238 test vectors can check the arithmetic.
"""
import base64
import hashlib
import hmac
import struct
import sys
import time
from urllib.parse import parse_qs, urlparse


def code(secret_b32: str, at: int, digits: int, period: int, algorithm: str) -> str:
    key = base64.b32decode(secret_b32.upper().replace(" ", "") + "=" * (-len(secret_b32) % 8))
    digest = hmac.new(key, struct.pack(">Q", at // period), getattr(hashlib, algorithm.lower())).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return str(value % 10**digits).zfill(digits)


def main(argv: list[str]) -> int:
    at = int(argv[2]) if len(argv) == 3 and argv[1] == "--at" else int(time.time())
    uri = urlparse(sys.stdin.read().strip())
    if uri.scheme != "otpauth" or uri.netloc != "totp":
        print("totp.py: stdin is not an otpauth://totp/ URI", file=sys.stderr)
        return 1
    query = parse_qs(uri.query)
    if "secret" not in query:
        print("totp.py: the otpauth URI has no secret parameter", file=sys.stderr)
        return 1
    print(
        code(
            query["secret"][0],
            at,
            int(query.get("digits", ["6"])[0]),
            int(query.get("period", ["30"])[0]),
            query.get("algorithm", ["SHA1"])[0],
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
