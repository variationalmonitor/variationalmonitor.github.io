"""Files Variational's team gives the owner are never published in clear: they are committed sealed. Stdlib only.

    python3 -I pipeline/supplied/seal.py seal <clear file>     write <clear file>.enc with the key file, creating the
                                                               key file first (os.urandom, mode 600) if there is none
    python3 -I pipeline/supplied/seal.py check [<file>.enc]    open a sealed file with the key and check its note's
                                                               SHA-256; prints nothing about the key

The format, identical on the runner and the Mac: MAGIC (name and version), a 16-byte random nonce, the ciphertext, a
32-byte tag. The keystream is SHAKE-256(key || nonce) read to the plaintext's length and XORed with it; the tag is
HMAC-SHA256(key, MAGIC || nonce || ciphertext) and is checked before anything is used.

The key: 32 random bytes, written as 64 hex characters. Read from the environment variable VM_SUPPLIED_KEY (hex; the
publish job passes the repository secret of that name to its build and gate steps only), else from the file named by
VM_SUPPLIED_KEY_FILE, by default ~/.config/variational-monitor/supplied.key (mode 600; the standby reads it there).
It is never printed, logged or written into the repository.
"""
import hashlib
import hmac
import json
import os
import stat
import sys

MAGIC = b"VMSEALED\x01"
NONCE = 16
TAG = 32
KEY_ENV = "VM_SUPPLIED_KEY"
KEY_FILE_ENV = "VM_SUPPLIED_KEY_FILE"
DEFAULT_KEY_FILE = os.path.join("~", ".config", "variational-monitor", "supplied.key")


class KeyError_(ValueError):
    """No usable key, or a key that does not open the file. The message names the variable, never the key."""


def key_file():
    return os.path.expanduser(os.environ.get(KEY_FILE_ENV) or DEFAULT_KEY_FILE)


def _parse(text, where):
    text = (text or "").strip()
    try:
        key = bytes.fromhex(text)
    except ValueError:
        key = b""
    if len(key) != 32:
        raise KeyError_("the key in %s is not 64 hex characters (32 bytes)" % where)
    return key


def load_key():
    """The key: VM_SUPPLIED_KEY, else the key file. Raises KeyError_ naming where it looked."""
    if os.environ.get(KEY_ENV):
        return _parse(os.environ[KEY_ENV], KEY_ENV)
    path = key_file()
    if not os.path.exists(path):
        raise KeyError_("no key: set %s or put the key in %s (%s)" % (KEY_ENV, path, KEY_FILE_ENV))
    with open(path, encoding="ascii") as fh:
        return _parse(fh.read(), "%s (%s)" % (path, KEY_FILE_ENV))


def _keystream_xor(key, nonce, data):
    ks = hashlib.shake_256(key + nonce).digest(len(data))
    return (int.from_bytes(data, "big") ^ int.from_bytes(ks, "big")).to_bytes(len(data), "big") if data else b""


def seal(plain, key, nonce=None):
    nonce = nonce or os.urandom(NONCE)
    body = _keystream_xor(key, nonce, plain)
    tag = hmac.new(key, MAGIC + nonce + body, hashlib.sha256).digest()
    return MAGIC + nonce + body + tag


def unseal(blob, key, name="the sealed file"):
    """The plaintext of a sealed blob. The tag is checked first; a wrong key or a changed file raises KeyError_."""
    if not blob.startswith(MAGIC) or len(blob) < len(MAGIC) + NONCE + TAG:
        raise KeyError_("%s is not a sealed file of this format" % name)
    nonce = blob[len(MAGIC):len(MAGIC) + NONCE]
    body, tag = blob[len(MAGIC) + NONCE:-TAG], blob[-TAG:]
    want = hmac.new(key, MAGIC + nonce + body, hashlib.sha256).digest()
    if not hmac.compare_digest(tag, want):
        raise KeyError_("the key (%s, else %s) does not open %s, or the file was changed" % (KEY_ENV, KEY_FILE_ENV, name))
    return _keystream_xor(key, nonce, body)


def open_file(path, key=None):
    """The plaintext of a sealed file on disk, with the key given or load_key()."""
    with open(path, "rb") as fh:
        blob = fh.read()
    return unseal(blob, key if key is not None else load_key(), os.path.basename(path))


def make_key_file(path):
    """Create the key file with 32 random bytes (mode 600) unless it exists. Returns True when it was created."""
    if os.path.exists(path):
        return False
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as fh:
        fh.write(os.urandom(32).hex() + "\n")
    os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    return True


def main(argv):
    if len(argv) >= 2 and argv[0] == "seal":
        clear = argv[1]
        created = make_key_file(key_file()) if not os.environ.get(KEY_ENV) else False
        with open(clear, "rb") as fh:
            plain = fh.read()
        out = clear + ".enc"
        with open(out + ".tmp", "wb") as fh:
            fh.write(seal(plain, load_key()))
        os.replace(out + ".tmp", out)
        print("sealed %s (%d bytes) -> %s; plaintext sha256 %s%s" % (os.path.basename(clear), len(plain), out,
              hashlib.sha256(plain).hexdigest(), "; a new key file was created" if created else ""))
        return 0
    if argv and argv[0] == "check":
        here = os.path.dirname(os.path.abspath(__file__))
        path = argv[1] if len(argv) > 1 else os.path.join(here, "variational", "market_detail.csv.xz.enc")
        try:
            plain = open_file(path)
        except (KeyError_, OSError) as exc:
            print("check failed: %s" % exc)
            return 1
        note_path = os.path.join(os.path.dirname(path), "market_detail.json")
        if os.path.exists(note_path):
            with open(note_path, encoding="utf-8") as fh:
                want = json.load(fh).get("sha256")
            if hashlib.sha256(plain).hexdigest() != want:
                print("check failed: %s opens, but its plaintext is not the file its note describes" % os.path.basename(path))
                return 1
        print("check ok: %s opens with the key and matches its note (%d bytes)" % (os.path.basename(path), len(plain)))
        return 0
    print(__doc__.strip().splitlines()[2])
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
