import json
import unittest
from base64 import b64encode
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

if __package__:
    from . import release
else:
    import release


def encoded(data):
    return b64encode(data).decode("ascii")


def public_key(key):
    return key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.key = Ed25519PrivateKey.generate()
        self.pem = public_key(self.key)
        self.files = {
            "yukai_pi.py": encoded(b"raise RuntimeError('must never execute')"),
            "fish_voice.py": encoded("print('Юкай')".encode()),
            "requirements-voice.txt": encoded(b"livekit==1.3.0"),
        }

    def signed(self, raw=None, **overrides):
        if raw is None:
            manifest = {"version": "1.10.0", "schema": 1, "files": self.files, **overrides}
            raw = json.dumps(manifest).encode()
        return json.dumps({"payload": encoded(raw), "signature": encoded(self.key.sign(raw))}).encode()

    def test_roundtrip_compiles_without_executing(self):
        result = release.verified_release(self.signed(), self.pem)
        self.assertEqual(result.version, "1.10.0")
        self.assertGreater(result.number, release.version_number("1.9.99"))
        self.assertEqual({name: encoded(data) for name, data in result.files.items()}, self.files)

    def test_versions(self):
        self.assertEqual(release.version_number("0.0.0"), (0, 0, 0))
        self.assertEqual(release.version_number("999999.2.3"), (999999, 2, 3))
        with self.assertRaises(ValueError):
            release.verified_release(self.signed(version="0.0.0"), self.pem)
        for bad in ("v1.2.3", "1.2.3-rc1", "1.2.03", "1.0.0\n", "-1.2.3", "1.2", "1000000.0.0", "１.0.1", 123):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                release.version_number(bad)

    def test_checks_original_bytes_before_reading_manifest(self):
        envelope = json.loads(self.signed())
        envelope["payload"] = encoded(b"not even JSON")
        with self.assertRaisesRegex(ValueError, "подпись"):
            release.verified_release(json.dumps(envelope).encode(), self.pem)
        for key in (public_key(Ed25519PrivateKey.generate()), public_key(X25519PrivateKey.generate()), b"invalid"):
            with self.assertRaises(ValueError):
                release.verified_release(self.signed(), key)

    def test_malformed_envelopes_and_duplicate_fields(self):
        valid = self.signed()
        raw = json.dumps({"version": "1.0.1", "schema": 1, "files": self.files}).encode()
        for package in (
            b"", b"null", b"[]", b"\xff", b"[" * 1200, b"x" * (release.MAX_BYTES + 1),
            b'{"payload":"ignored",' + valid[1:], b'{"extra":true,' + valid[1:],
            valid.replace(b'"payload": "', b'"payload": "!'), self.signed(b'{"schema":2,' + raw[1:]),
            self.signed(raw.replace(b'"files": {', b'"files": {"yukai_pi.py":"YQ==",')),
            self.signed(schema=True), self.signed(schema=1.0), self.signed(schema=2),
            self.signed(extra="unknown"), self.signed(files=[]),
        ):
            with self.assertRaises(ValueError):
                release.verified_release(package, self.pem)

    def test_rejects_missing_files_paths_and_links(self):
        with self.assertRaises(ValueError):
            release.verified_release(self.signed(files={}), self.pem)
        for path in (".env", "../yukai_pi.py", "/tmp/evil", "C:\\evil", "yukai.service"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                release.verified_release(self.signed(files={**self.files, path: encoded(b"x")}), self.pem)
        for value in ("", "YQ", "YR==", 1, {"symlink": "../.env"}, encoded(b"x" * (512 * 1024 + 1))):
            with self.assertRaises(ValueError):
                release.verified_release(self.signed(files={**self.files, "fish_voice.py": value}), self.pem)

    def test_bad_python_has_no_source_in_error(self):
        self.files["fish_voice.py"] = encoded(b"secret_value = (")
        with self.assertRaises(ValueError) as error:
            release.verified_release(self.signed(), self.pem)
        self.assertNotIn("secret_value", str(error.exception))


class FetchTests(unittest.TestCase):
    url = "https://raw.githubusercontent.com/Imba-Sharik/kika/pi-updates/stable.json"

    def setUp(self):
        self.https = self.enterContext(patch.object(release.http.client, "HTTPSConnection"))
        self.conn = self.https.return_value
        self.response = self.conn.getresponse.return_value.__enter__.return_value
        self.response.status = 200
        self.response.length = 3
        self.response.read.return_value = b"abc"

    def test_direct_bounded_read(self):
        self.assertEqual(release.fetch_release(self.url), b"abc")
        self.https.assert_called_once_with("raw.githubusercontent.com", timeout=6)
        self.conn.request.assert_called_once_with("GET", "/Imba-Sharik/kika/pi-updates/stable.json")
        self.response.read.assert_called_once_with(2 * 1024 * 1024 + 1)
        self.conn.close.assert_called_once()

    def test_rejects_other_hosts_credentials_and_redirects(self):
        for url in ("file:///etc/hosts", "http://raw.githubusercontent.com/u", self.url + "?token=s",
                    "https://raw.githubusercontent.com.invalid/t", "https://raw.githubusercontent.com@evil.test/",
                    "https://u:p@raw.githubusercontent.com/t", self.url + "/../x", self.url + "\n"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                release.fetch_release(url)
        self.https.assert_not_called()
        self.response.status = 302
        with self.assertRaises(ValueError):
            release.fetch_release(self.url)
        self.conn.request.assert_called_once()
        self.response.read.assert_not_called()

    def test_rejects_invalid_lengths_and_timeouts(self):
        self.response.length = release.MAX_BYTES + 1
        with self.assertRaises(ValueError):
            release.fetch_release(self.url)
        self.response.read.assert_not_called()
        for length, data in ((None, b"x" * (release.MAX_BYTES + 1)), (None, b""), (4, b"abc")):
            self.response.length = length
            self.response.read.return_value = data
            with self.assertRaises(ValueError):
                release.fetch_release(self.url)
        self.conn.request.side_effect = TimeoutError("secret")
        with self.assertRaises(ValueError) as error:
            release.fetch_release(self.url)
        self.assertNotIn("secret", str(error.exception))


if __name__ == "__main__":
    unittest.main()
