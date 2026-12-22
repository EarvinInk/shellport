#!/usr/bin/env python3
"""An ssh-agent holding one software "FIDO2" key, to test security-key logins
without hardware. Usage: fake_sk_agent.py SOCKET PUBKEY_FILE (written on start)."""
import base64, hashlib, os, socket, struct, sys, threading
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

s = lambda b: struct.pack(">I", len(b)) + b
ALG, APP = b"sk-ssh-ed25519@openssh.com", b"ssh:"
key = Ed25519PrivateKey.generate()
blob = s(ALG) + s(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)) + s(APP)


def read(c, n):
    b = b""
    while len(b) < n:
        d = c.recv(n - len(b))
        if not d:
            raise EOFError
        b += d
    return b


def serve(c):
    try:
        while True:
            m = read(c, struct.unpack(">I", read(c, 4))[0])
            if m[0] == 11:
                r = b"\x0c" + struct.pack(">I", 1) + s(blob) + s(b"fake-sk")
            elif m[0] == 13:
                n = struct.unpack(">I", m[1:5])[0]
                rest = m[5 + n :]
                data = rest[4 : 4 + struct.unpack(">I", rest[:4])[0]]
                tail = b"\x01" + struct.pack(">I", 7)  # touched, counter
                h = lambda x: hashlib.sha256(x).digest()
                r = b"\x0e" + s(s(ALG) + s(key.sign(h(APP) + tail + h(data))) + tail)
            else:
                r = b"\x05"
            c.sendall(s(r))
    except EOFError:
        c.close()


sock = socket.socket(socket.AF_UNIX)
sock.bind(sys.argv[1])
sock.listen()
with open(sys.argv[2] + ".tmp", "w") as f:
    f.write(f"{ALG.decode()} {base64.b64encode(blob).decode()} fake-sk\n")
os.rename(sys.argv[2] + ".tmp", sys.argv[2])
while True:
    threading.Thread(target=serve, args=(sock.accept()[0],), daemon=True).start()
