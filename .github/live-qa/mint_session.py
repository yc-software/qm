import base64, hashlib, html, http.client, re, secrets, sys, urllib.parse


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def request(port, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("localhost", port, timeout=20)
    conn.request(method, path, body=body, headers=headers or {})
    r = conn.getresponse()
    data = r.read().decode(errors="ignore")
    return r.status, r.getheaders(), data


def mint(port):
    origin = "http://localhost:%d" % port
    verifier = b64(secrets.token_bytes(32))
    challenge = b64(hashlib.sha256(verifier.encode()).digest())
    state = b64(secrets.token_bytes(32))
    path = "/auth/desktop?" + urllib.parse.urlencode(dict(challenge=challenge, state=state))
    nav = {"sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "accept": "text/html"}
    status, headers, page = request(port, "GET", path, headers=nav)
    found = re.search(r'name="confirm" value="([^"]+)"', page)
    if status != 200 or not found:
        raise RuntimeError("desktop page %s %s" % (status, page[:200]))
    form = urllib.parse.urlencode(dict(confirm=html.unescape(found.group(1))))
    status, headers, page = request(port, "POST", path, body=form, headers=dict(
        nav, **{"sec-fetch-site": "same-origin", "origin": origin, "content-type": "application/x-www-form-urlencoded"}))
    location = dict((k.lower(), v) for k, v in headers).get("location", "")
    query = urllib.parse.parse_qs(urllib.parse.urlparse(location).query)
    if "code" not in query:
        found = re.search(r'qm-desktop://auth/callback\?[^"\'<\s]+', html.unescape(page))
        query = urllib.parse.parse_qs(urllib.parse.urlparse(found.group(0)).query) if found else {}
    if "code" not in query:
        raise RuntimeError("no callback code %s %s" % (status, page[:200]))
    form = urllib.parse.urlencode(dict(code=query["code"][0], verifier=verifier, state=state))
    status, headers, page = request(port, "POST", "/auth/desktop/redeem", body=form,
                                    headers={"content-type": "application/x-www-form-urlencoded"})
    for k, v in headers:
        if k.lower() == "set-cookie" and v.startswith("portal_session="):
            value = v.split(";", 1)[0].split("=", 1)[1]
            if value:
                return value
    raise RuntimeError("redeem %s %s" % (status, page[:200]))


if __name__ == "__main__":
    token = mint(int(sys.argv[1]))
    print("minted", len(token))
