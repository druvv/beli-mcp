"""Offline tests: the OAuth gate, and that only allowed upstream tools get through.

Upstream here is a stand-in stdio server (fake_upstream.py) with a mix of
allowed and hidden tool names, spoken to over real stdio.
"""

import base64
import hashlib
import json
import sys
import time
import urllib.parse
from pathlib import Path

import httpx
import pytest
from starlette.testclient import TestClient

import beli_gateway as g

PUBLIC = "https://beli.example"
CLIENT = "test-client"
REDIRECT = "https://claude.ai/api/mcp/auth_callback"
FAKE = Path(__file__).with_name("fake_upstream.py")


@pytest.fixture
def upstream(monkeypatch):
    monkeypatch.setenv("BELI_PASSWORD", "beli-secret")
    monkeypatch.setenv("BELI_MCP_CLIENT_ID", CLIENT)
    monkeypatch.setenv("GOOGLE_CLIENT_SECRET", "g-secret")
    monkeypatch.setenv("NODE_USE_ENV_PROXY", "1")
    return g.Upstream(sys.executable, [str(FAKE)])


# ---------------------------------------------------------------- tool filter


async def test_lists_only_allowed_tools(upstream):
    names = {t.name for t in await upstream.tools()}
    assert names == {"search_places", "bookmark", "get_been"}


@pytest.mark.parametrize("name", ["rank_place", "upload_photo", "login", "nonexistent"])
async def test_hidden_tools_are_refused_without_reaching_upstream(upstream, name):
    r = await upstream.call(name, {"imagePath": "/etc/passwd"})
    assert r.isError and "Unknown tool" in r.content[0].text


async def test_allowed_call_is_forwarded_with_arguments(upstream):
    r = await upstream.call("search_places", {"term": "Danbo"})
    assert not r.isError
    assert json.loads(r.content[0].text)["term"] == "Danbo"


async def test_upstream_errors_pass_through(upstream):
    r = await upstream.call("bookmark", {"businessId": 1})
    assert r.isError and "blocked" in r.content[0].text


async def test_upstream_sees_beli_env_but_not_the_connector_password(upstream):
    r = await upstream.call("get_been", {})
    seen = json.loads(r.content[0].text)
    assert seen["BELI_PASSWORD"] == "beli-secret"
    # Routing Beli through a proxy depends on these reaching upstream.
    assert "NODE_USE_ENV_PROXY" in upstream.params.env
    assert "BELI_MCP_CLIENT_ID" not in seen


# ---------------------------------------------------------------- exit-node egress gate

EXIT = "100.64.0.7"


def egress(status):
    def handler(request):
        assert request.url.path == "/localapi/v0/status"
        return httpx.Response(200, json=status)
    return g.Egress("/unused", EXIT, httpx.MockTransport(handler))


GOOD = {"BackendState": "Running",
        "ExitNodeStatus": {"Online": True, "TailscaleIPs": [f"{EXIT}/32", "fd7a::1/128"]}}


async def test_call_goes_through_when_the_exit_node_is_the_live_exit_node(upstream):
    upstream.egress = egress(GOOD)
    r = await upstream.call("search_places", {"term": "x"})
    assert not r.isError


@pytest.mark.parametrize("status,why", [
    ({"BackendState": "Running"}, "no exit node set"),
    ({"BackendState": "Running", "ExitNodeStatus": {"Online": True, "TailscaleIPs": ["100.1.2.3/32"]}},
     "wrong exit node"),
    ({"BackendState": "Running", "ExitNodeStatus": {"Online": False, "TailscaleIPs": [f"{EXIT}/32"]}},
     "offline"),
    ({"BackendState": "NeedsLogin"}, "NeedsLogin"),
])
async def test_call_is_refused_unless_the_exit_node_is_routing(upstream, status, why):
    upstream.egress = egress(status)
    r = await upstream.call("search_places", {"term": "x"})
    assert r.isError and why in r.content[0].text and "Not sent to Beli" in r.content[0].text


async def test_unreachable_egress_node_refuses(upstream):
    def boom(request):
        raise httpx.ConnectError("no socket")
    upstream.egress = g.Egress("/unused", EXIT, httpx.MockTransport(boom))
    r = await upstream.call("search_places", {"term": "x"})
    assert r.isError and "unreachable" in r.content[0].text


# ---------------------------------------------------------------- OAuth gate

GCLIENT = "g-client.apps.googleusercontent.com"
ME = "me@gmail.com"


def id_token(**claims):
    body = {"iss": "https://accounts.google.com", "aud": GCLIENT, "exp": time.time() + 300,
            "email": ME, "email_verified": True} | claims
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
    return f"{enc({'alg': 'RS256'})}.{enc(body)}.sig"


class FakeGoogle:
    """Google's token endpoint. `claims` is what the next ID token says."""

    def __init__(self):
        self.claims = {}
        self.status = 200
        self.seen = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        form = urllib.parse.parse_qs(request.content.decode())
        self.seen.append(form)
        if self.status != 200:
            return httpx.Response(self.status, json={"error": "invalid_grant"})
        return httpx.Response(200, json={"access_token": "x", "id_token": id_token(**self.claims)})


@pytest.fixture
def google():
    return FakeGoogle()


@pytest.fixture
def client(tmp_path, upstream, google):
    gg = g.Google(GCLIENT, "g-secret", f"{PUBLIC}/google/callback", httpx.MockTransport(google))
    prov = g.Provider(PUBLIC, CLIENT, [REDIRECT], gg, [ME], tmp_path)
    app = g.build(prov, upstream, PUBLIC, "127.0.0.1", 8088).streamable_http_app()
    with TestClient(app, base_url=PUBLIC, follow_redirects=False) as c:
        c.prov = prov
        yield c


def pkce():
    verifier = "v" * 64
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    return verifier, challenge


def start(client, redirect=REDIRECT, client_id=CLIENT):
    _, challenge = pkce()
    return client.get("/authorize", params={
        "response_type": "code", "client_id": client_id, "redirect_uri": redirect, "state": "st",
        "code_challenge": challenge, "code_challenge_method": "S256"})


def login(client):
    """/authorize -> Google -> /google/callback; returns the callback response."""
    r = start(client)
    assert r.status_code == 302, r.text
    to_google = urllib.parse.urlparse(r.headers["location"])
    assert f"{to_google.scheme}://{to_google.netloc}{to_google.path}" == g.GOOGLE_AUTH
    q = urllib.parse.parse_qs(to_google.query)
    assert q["client_id"] == [GCLIENT] and q["scope"] == ["openid email"]
    assert q["redirect_uri"] == [f"{PUBLIC}/google/callback"] and q["login_hint"] == [ME]
    assert q["code_challenge_method"] == ["S256"]
    return client.get("/google/callback", params={"code": "gcode", "state": q["state"][0]})


def test_full_flow_then_tools_over_http(client, google):
    assert client.post("/mcp", json={}).status_code == 401
    r = login(client)
    assert r.status_code == 302, r.text
    # Google got our PKCE verifier and secret on the back channel.
    assert google.seen[0]["code_verifier"] and google.seen[0]["client_secret"] == ["g-secret"]
    loc = urllib.parse.urlparse(r.headers["location"])
    assert f"{loc.scheme}://{loc.netloc}{loc.path}" == REDIRECT
    q = urllib.parse.parse_qs(loc.query)
    assert q["state"] == ["st"]
    verifier, _ = pkce()
    tok = client.post("/token", data={"grant_type": "authorization_code", "code": q["code"][0],
                                      "client_id": CLIENT, "redirect_uri": REDIRECT, "code_verifier": verifier})
    assert tok.status_code == 200, tok.text
    hdrs = {"Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {tok.json()['access_token']}"}
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}}
    r = client.post("/mcp", json=init, headers=hdrs)
    assert r.status_code == 200, r.text
    hdrs["mcp-session-id"] = r.headers["mcp-session-id"]
    client.post("/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"}, headers=hdrs)
    r = client.post("/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, headers=hdrs)
    assert r.status_code == 200
    assert "search_places" in r.text and "rank_place" not in r.text and "upload_photo" not in r.text
    stored = client.prov.token_file.read_text()
    assert tok.json()["access_token"] not in stored


@pytest.mark.parametrize("claims", [
    {"email": "someone@gmail.com"},
    {"email": "ME@gmail.com", "email_verified": False},
    {"aud": "other-client.apps.googleusercontent.com"},
    {"iss": "https://evil.example"},
    {"exp": 1},
])
def test_wrong_or_unverified_google_identity_is_refused(client, google, claims):
    google.claims = claims
    r = login(client)
    assert r.status_code == 403 and "code=" not in r.headers.get("location", "")
    assert not client.prov.codes


def test_email_match_ignores_case(client, google):
    google.claims = {"email": "Me@Gmail.com"}
    assert login(client).status_code == 302


def test_google_refusing_the_code_is_refused(client, google):
    google.status = 400
    assert login(client).status_code == 403


def test_callback_state_is_single_use_and_must_exist(client):
    assert client.get("/google/callback", params={"code": "c", "state": "made-up"}).status_code == 400
    r = start(client)
    state = urllib.parse.parse_qs(urllib.parse.urlparse(r.headers["location"]).query)["state"][0]
    assert client.get("/google/callback", params={"code": "c", "state": state}).status_code == 302
    assert client.get("/google/callback", params={"code": "c", "state": state}).status_code == 400


def test_cancelled_at_google(client):
    assert client.get("/google/callback", params={"error": "access_denied", "state": "x"}).status_code == 400


def test_foreign_redirect_and_client_refused(client):
    r = start(client, redirect="https://evil.example/cb")
    assert r.status_code == 400 and "evil" not in r.headers.get("location", "")
    assert start(client, client_id="someone-else").status_code == 400


def test_no_dynamic_registration_and_no_password_login(client):
    assert client.post("/register", json={"redirect_uris": ["https://evil.example/cb"]}).status_code == 404
    assert client.post("/login", data={"password": "x"}).status_code == 404
    meta = client.get("/.well-known/oauth-authorization-server").json()
    assert "registration_endpoint" not in meta


def test_unknown_host_refused(client):
    r = client.post("/mcp", json={}, headers={"Host": "attacker.example"})
    assert r.status_code in (401, 421, 403)


def test_pending_logins_are_capped(client):
    for _ in range(80):
        start(client)
    assert len(client.prov.pending) <= 50


# ---------------------------------------------------------------- allowlist config


def test_tools_env_replaces_the_default_allowlist():
    assert g.allowed_tools(None) == g.DEFAULT_TOOLS
    assert g.allowed_tools(" search_places, rank_place ,") == {"search_places", "rank_place"}


@pytest.mark.parametrize("name", sorted(g.NEVER))
def test_tools_env_cannot_expose_never_tools(name):
    with pytest.raises(SystemExit):
        g.allowed_tools(f"search_places,{name}")


async def test_never_tools_stay_hidden_even_if_allowed(monkeypatch):
    up = g.Upstream(sys.executable, [str(FAKE)], allowed=frozenset({"search_places", "upload_photo"}))
    assert {t.name for t in await up.tools()} == {"search_places"}
    r = await up.call("upload_photo", {"imagePath": "/etc/passwd"})
    assert r.isError and "Unknown tool" in r.content[0].text
