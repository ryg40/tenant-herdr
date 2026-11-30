// node --test mods-local/browser/
import test from "node:test";
import assert from "node:assert/strict";
import { addressOf, credentials, linkOf, LINK } from "./address.js";

const go = (url) => ({ kind: "go", url });

test("a text with an allowed scheme is used as it is", () => {
  for (const text of ["https://example.com/a?b#c", "http://127.0.0.1:8000/", "data:text/html,<h1>a b</h1>", "about:blank"]) {
    assert.deepEqual(addressOf(text), go(text));
  }
});

test("a bare host gets https", () => {
  assert.deepEqual(addressOf(" example.com/path "), go("https://example.com/path"));
  assert.deepEqual(addressOf("example.com:8080/x"), go("https://example.com:8080/x"));
});

test("a loopback host with a port gets http", () => {
  assert.deepEqual(addressOf("localhost:3000"), go("http://localhost:3000"));
  assert.deepEqual(addressOf("127.0.0.1:8000/x"), go("http://127.0.0.1:8000/x"));
  assert.deepEqual(addressOf("[::1]:8080"), go("http://[::1]:8080"));
});

test("an empty text does nothing", () => {
  assert.deepEqual(addressOf("   "), { kind: "none" });
});

test("a text with a space that is no address gives a hint", () => {
  assert.deepEqual(addressOf("is example.com down"), { kind: "hint" });
});

test("a refused scheme goes to the engine unchanged", () => {
  for (const text of ["ftp://example.com/", "file:///etc/passwd", "javascript:alert(1)", "herdr-x:thing"]) {
    assert.deepEqual(addressOf(text), go(text));
  }
});

test("a known scheme with a numeric rest is no host", () => {
  for (const text of ["file:80", "javascript:1", "FILE:80/x"]) {
    assert.deepEqual(addressOf(text), go(text));
  }
  assert.deepEqual(addressOf("foo:80"), { kind: "hint" });
});

test("a backslash is no part of a guessed host", () => {
  for (const text of ["intranet\\.example.com", "localhost\\@example.com", "example.com\\x"]) {
    assert.deepEqual(addressOf(text), { kind: "hint" });
  }
});

test("an http(s) address with a user name or a password is refused", () => {
  for (const url of ["https://user:pass@example.com/", "https://user@example.com/", "HTTP://u@127.0.0.1:8000/", "https:\\\\user@example.com/"]) {
    assert.equal(credentials(url), true, url);
    assert.equal(linkOf(LINK + url), null, url);
  }
  for (const url of ["https://example.com/a@b?c=@d#@e", "data:text/html,a@b", "https://example.com/"]) {
    assert.equal(credentials(url), false, url);
  }
});

test("a link command loads only the address it carries", () => {
  assert.equal(linkOf("link"), null);
  assert.equal(linkOf(LINK + "https://example.com/a@b"), "https://example.com/a@b");
  for (const url of ["file:///etc/passwd", "javascript:1", "https://example.com/a b"]) {
    assert.equal(linkOf(LINK + url), null, url);
  }
});

test("an http(s) address loads only with the host that its text spells", () => {
  for (const text of ["https://example.com\\@evil.test/", "https://example.com\\.evil.test/", "123:80", "%66oo:80", "0x7f.1",
    "https://0x7f.1/", "https://%66oo.test/", "https:///example.com/"]) {
    assert.deepEqual(addressOf(text), { kind: "hint" }, text);
    assert.equal(linkOf(LINK + (text.startsWith("https:") ? text : "https://" + text)), null, text);
  }
  const kept = [["example.com:8080", "https://example.com:8080"], ["localhost:3000", "http://localhost:3000"],
    ["[::1]:8080", "http://[::1]:8080"], ["127.0.0.1:8000", "http://127.0.0.1:8000"], ["1.2.3.4", "https://1.2.3.4"],
    ["example.com.:8080", "https://example.com.:8080"], ["bücher.de", "https://bücher.de"], ["EXAMPLE.com", "https://EXAMPLE.com"],
    ["data:text/html,<p>a b</p>", "data:text/html,<p>a b</p>"]];
  for (const [text, url] of kept) assert.deepEqual(addressOf(text), go(url), text);
});
